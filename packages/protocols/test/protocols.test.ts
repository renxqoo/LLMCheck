import { describe, expect, test } from "bun:test";
import { SseStreamInspector } from "@llmcheck/wire-proxy";
import {
  assistantMessage,
  buildAnthropicMessagesRequest,
  buildGeminiGenerateRequest,
  buildOpenAiChatRequest,
  buildOpenAiResponsesRequest,
  callRealtimeWebSocketProbe,
  callVideoGenerationAsync,
  computeAudioErrorRates,
  computeLatencyDistribution,
  computeLatencyWaterfall,
  createAntiDownscalePng,
  createTestMp4Bytes,
  createTestPdfBytes,
  createTestPngBytes,
  createTestWavBytes,
  diagnoseResponseIssue,
  estimateCostUsd,
  estimateTokensLocal,
  getModelPricing,
  parseAnthropicMessagesJson,
  parseAnthropicMessagesSse,
  parseGeminiGenerateJson,
  parseGeminiGenerateSse,
  parseOpenAiChatJson,
  parseOpenAiChatSse,
  parseOpenAiResponsesJson,
  parseOpenAiResponsesSse,
  validateAudioBytes,
  validateImageBytes,
  validateOutboundUrl,
  validateVideoBytes,
} from "../src/index.ts";

describe("@llmcheck/protocols", () => {
  test("parses valid OpenAI Chat SSE and flags missing [DONE] or broken tool JSON", () => {
    const ok = parseOpenAiChatSse({
      statusCode: 200,
      frames: [
        {
          data: JSON.stringify({
            id: "chatcmpl-1",
            model: "gpt-5",
            choices: [{ delta: { content: "Hi" } }],
          }),
          isComment: false,
        },
        {
          data: JSON.stringify({
            id: "chatcmpl-1",
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 2,
              total_tokens: 12,
            },
          }),
          isComment: false,
        },
        { data: "[DONE]", isComment: false },
      ],
      utf8Corrupted: false,
      invalidJsonFrames: 0,
      hasDoneSentinel: true,
      abortedEarly: false,
      rawBodyText: "",
      headers: {},
      totalMs: 42,
    });
    expect(ok.ok).toBe(true);
    expect(ok.text).toBe("Hi");
    expect(ok.streamValidation?.stateTransitionsValid).toBe(true);

    const broken = parseOpenAiChatSse({
      statusCode: 200,
      frames: [
        {
          data: JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      function: { name: "add", arguments: '{"a":' },
                    },
                  ],
                },
              },
            ],
          }),
          isComment: false,
        },
      ],
      utf8Corrupted: true,
      invalidJsonFrames: 0,
      hasDoneSentinel: false,
      abortedEarly: false,
      rawBodyText: "",
      headers: {},
      totalMs: 42,
    });
    expect(broken.streamValidation?.stateTransitionsValid).toBe(false);
    expect(broken.streamValidation?.toolCallJsonBroken).toBe(true);
    expect(broken.streamValidation?.utf8Corrupted).toBe(true);
  });

  test("validates Anthropic SSE lifecycle including thinking signature and unclosed blocks", () => {
    const valid = parseAnthropicMessagesSse({
      statusCode: 200,
      frames: [
        {
          event: "message_start",
          data: JSON.stringify({
            type: "message_start",
            message: {
              id: "msg_1",
              model: "claude-opus-4-6",
              usage: { input_tokens: 25 },
            },
          }),
          isComment: false,
        },
        {
          event: "content_block_start",
          data: JSON.stringify({
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking" },
          }),
          isComment: false,
        },
        {
          event: "content_block_delta",
          data: JSON.stringify({
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "Step 1" },
          }),
          isComment: false,
        },
        {
          event: "content_block_delta",
          data: JSON.stringify({
            type: "content_block_delta",
            index: 0,
            delta: { type: "signature_delta", signature: "sig_abc123" },
          }),
          isComment: false,
        },
        {
          event: "content_block_stop",
          data: JSON.stringify({ type: "content_block_stop", index: 0 }),
          isComment: false,
        },
        {
          event: "content_block_start",
          data: JSON.stringify({
            type: "content_block_start",
            index: 1,
            content_block: { type: "text" },
          }),
          isComment: false,
        },
        {
          event: "content_block_delta",
          data: JSON.stringify({
            type: "content_block_delta",
            index: 1,
            delta: { type: "text_delta", text: "Answer" },
          }),
          isComment: false,
        },
        {
          event: "content_block_stop",
          data: JSON.stringify({ type: "content_block_stop", index: 1 }),
          isComment: false,
        },
        {
          event: "message_delta",
          data: JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 15 },
          }),
          isComment: false,
        },
        {
          event: "message_stop",
          data: JSON.stringify({ type: "message_stop" }),
          isComment: false,
        },
      ],
      utf8Corrupted: false,
      invalidJsonFrames: 0,
      abortedEarly: false,
      rawBodyText: "",
      headers: {},
      totalMs: 55,
    });
    expect(valid.thinkingSignature).toBe("sig_abc123");
    expect(valid.text).toBe("Answer");
    expect(valid.streamValidation?.stateTransitionsValid).toBe(true);
    expect(valid.usage.totalTokens).toBe(40);
  });

  test("validates OpenAI Responses SSE lifecycle and encrypted_content extraction", () => {
    const resp = parseOpenAiResponsesSse({
      statusCode: 200,
      frames: [
        {
          event: "response.created",
          data: JSON.stringify({
            type: "response.created",
            response: { id: "resp_1", model: "gpt-5" },
          }),
          isComment: false,
        },
        {
          event: "response.output_item.done",
          data: JSON.stringify({
            type: "response.output_item.done",
            item: {
              type: "reasoning",
              id: "rs_1",
              encrypted_content: "enc_blob_xyz",
            },
          }),
          isComment: false,
        },
        {
          event: "response.output_text.delta",
          data: JSON.stringify({
            type: "response.output_text.delta",
            delta: "Done",
          }),
          isComment: false,
        },
        {
          event: "response.completed",
          data: JSON.stringify({
            type: "response.completed",
            response: {
              id: "resp_1",
              status: "completed",
              usage: {
                input_tokens: 12,
                output_tokens: 5,
                output_tokens_details: { reasoning_tokens: 3 },
              },
            },
          }),
          isComment: false,
        },
      ],
      utf8Corrupted: false,
      invalidJsonFrames: 0,
      abortedEarly: false,
      rawBodyText: "",
      headers: {},
      totalMs: 30,
    });
    expect(resp.encryptedReasoning?.encryptedContent).toBe("enc_blob_xyz");
    expect(resp.usage.reasoningTokens).toBe(3);
    expect(resp.streamValidation?.stateTransitionsValid).toBe(true);
  });

  test("parses Gemini SSE thoughtSignature and usageMetadata", () => {
    const resp = parseGeminiGenerateSse({
      statusCode: 200,
      frames: [
        {
          data: JSON.stringify({
            modelVersion: "gemini-3-pro",
            candidates: [
              {
                content: {
                  parts: [
                    {
                      thought: true,
                      text: "thinking...",
                      thoughtSignature: "gem_sig_999",
                    },
                    { text: "Hello Gemini" },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 20,
              candidatesTokenCount: 8,
              thoughtsTokenCount: 12,
              totalTokenCount: 40,
            },
          }),
          isComment: false,
        },
      ],
      utf8Corrupted: false,
      invalidJsonFrames: 0,
      abortedEarly: false,
      rawBodyText: "",
      headers: {},
      totalMs: 25,
    });
    expect(resp.thinkingSignature).toBe("gem_sig_999");
    expect(resp.usage.reasoningTokens).toBe(12);
    expect(resp.streamValidation?.stateTransitionsValid).toBe(true);
  });

  test("validates generated PNG, WAV, and MP4 fixtures and rejects corrupt payloads", async () => {
    const png = createTestPngBytes(16, 16);
    const pngCheck = validateImageBytes(png);
    expect(pngCheck.valid).toBe(true);
    expect(pngCheck.width).toBe(16);
    expect(pngCheck.height).toBe(16);
    expect(validateImageBytes(new Uint8Array([1, 2, 3, 4])).valid).toBe(false);

    const wav = createTestWavBytes(300);
    const wavCheck = validateAudioBytes(wav);
    expect(wavCheck.valid).toBe(true);
    expect(wavCheck.isSilent).toBe(false);
    expect(wavCheck.sampleRate).toBe(16000);

    const mp4 = createTestMp4Bytes();
    const mp4Check = await validateVideoBytes(mp4);
    expect(mp4Check.valid).toBe(true);
    expect(mp4Check.format).toBe("mp4");
    expect((await validateVideoBytes(new Uint8Array(64))).valid).toBe(false);
  });

  test("estimates local tokens and costs consistently", () => {
    expect(estimateTokensLocal("Hello world")).toBeGreaterThan(0);
    expect(estimateTokensLocal("你好世界人工智能测试")).toBeGreaterThan(5);
    expect(
      estimateCostUsd("claude-opus-4-6", {
        inputTokens: 1000,
        outputTokens: 1000,
      }),
    ).toBe(0.03);
    expect(
      estimateCostUsd("claude-opus-4-1", {
        inputTokens: 1000,
        outputTokens: 1000,
      }),
    ).toBe(0.09);
  });

  test("enforces Anthropic max_tokens > budget_tokens, uncapped >500-frame SSE, and SSRF guard", async () => {
    const built = buildAnthropicMessagesRequest(
      "https://api.anthropic.com",
      "sk-test",
      {
        protocol: "anthropic-messages",
        model: "claude-opus-4-6",
        messages: [{ role: "user", content: "Solve 2+2" }],
        maxTokens: 256,
        thinking: { enabled: true, budgetTokens: 2048 },
      },
    );
    expect(Number(built.body.max_tokens)).toBeGreaterThan(2048);

    // Uncapped SSE inspector must retain >600 frames and >6KB single-frame payload
    const inspector = new SseStreamInspector({
      startedAtMs: 0,
      uncapped: true,
      redact: false,
    });
    const enc = new TextEncoder();
    const bigPayload = "x".repeat(6000);
    for (let i = 0; i < 610; i++) {
      const payload = i === 609 ? bigPayload : `tok_${i}`;
      inspector.pushChunk(
        enc.encode(`data: ${JSON.stringify({ v: payload })}\n\n`),
        i,
      );
    }
    const res = inspector.finish();
    expect(res.frames.length).toBe(610);
    expect(JSON.parse(res.frames[609]!.data).v.length).toBe(6000);

    // SSRF guard blocks cloud metadata & loopback when enabled
    await expect(
      validateOutboundUrl("http://169.254.169.254/latest/meta-data", {
        blockPrivateNetwork: true,
      }),
    ).rejects.toThrow("SSRF");
    await expect(
      validateOutboundUrl("http://127.0.0.1:8080/v1", {
        blockPrivateNetwork: true,
      }),
    ).rejects.toThrow("SSRF");
  });

  test("classifies error root-causes across 401 header mismatch, 429 rate limits, 524 timeouts, fake alive & fake streaming", () => {
    const auth401 = diagnoseResponseIssue({
      protocol: "anthropic-messages",
      response: {
        protocol: "anthropic-messages",
        statusCode: 401,
        ok: false,
        text: "",
        toolCalls: [],
        usage: {},
        rawBodyText:
          '{"error":{"message":"Missing Authorization Bearer header; x-api-key rejected"}}',
        headers: {},
        totalMs: 25,
        aborted: false,
      },
    });
    expect(auth401?.category).toBe("AUTH_HEADER_MISMATCH");
    expect(auth401?.owner).toBe("relay_gateway");

    const rl429 = diagnoseResponseIssue({
      protocol: "openai-chat",
      response: {
        protocol: "openai-chat",
        statusCode: 429,
        ok: false,
        text: "",
        toolCalls: [],
        usage: {},
        rawBodyText: '{"error":{"message":"rate limit"}}',
        headers: { "retry-after": "15", "x-ratelimit-remaining-requests": "0" },
        totalMs: 12,
        aborted: false,
      },
    });
    expect(rl429?.category).toBe("RATE_LIMITED");
    expect(rl429?.rateLimit?.retryAfterSec).toBe(15);

    const cf524 = diagnoseResponseIssue({
      protocol: "anthropic-messages",
      response: {
        protocol: "anthropic-messages",
        statusCode: 524,
        ok: false,
        text: "",
        toolCalls: [],
        usage: {},
        rawBodyText: "timeout",
        headers: { "cf-ray": "abc123" },
        totalMs: 100_000,
        aborted: false,
      },
    });
    expect(cf524?.category).toBe("GATEWAY_IDLE_TIMEOUT");
    expect(cf524?.owner).toBe("cdn_waf");

    const fakeAlive = diagnoseResponseIssue({
      protocol: "openai-chat",
      response: {
        protocol: "openai-chat",
        statusCode: 200,
        ok: true,
        text: "",
        toolCalls: [],
        usage: {},
        rawBodyText: '{"choices":[{"message":{"content":""}}]}',
        headers: {},
        totalMs: 50,
        aborted: false,
      },
    });
    expect(fakeAlive?.category).toBe("HTTP_200_FAKE_ALIVE");
  });

  test("separates SSE event gaps from gaps in visible output across protocols", () => {
    const formats = {
      "openai-chat": { choices: [{ delta: { content: "x" } }] },
      "openai-responses": { type: "response.output_text.delta", delta: "x" },
      "anthropic-messages": {
        type: "content_block_delta",
        delta: { type: "text_delta", text: "x" },
      },
      "gemini-generate": {
        candidates: [{ content: { parts: [{ text: "x" }] } }],
      },
    };
    for (const protocol of Object.keys(formats) as (keyof typeof formats)[]) {
      const text = formats[protocol];
      const control = { type: "ping" };
      const measure = (...events: [number, object | "comment"][]) => {
        const inspector = new SseStreamInspector({ startedAtMs: 0 });
        for (const [time, data] of events) {
          const sse =
            data === "comment"
              ? ": keepalive"
              : `data: ${JSON.stringify(data)}`;
          inspector.pushChunk(new TextEncoder().encode(sse + "\n\n"), time);
        }
        const result = inspector.finish();
        return computeLatencyWaterfall({
          protocol,
          totalMs: 20000,
          usage: {},
          outputTextLength: 0,
          frames: result.frames,
          itlStats: result,
        });
      };
      const before = measure([5000, control], [8100, text], [8180, text]);
      expect(before.maxItlMs).toBe(3100);
      expect(before.maxEventGapPhase).toBe("before_output");
      expect(before.maxVisibleGapMs).toBe(80);
      const during = measure(
        [5000, text],
        [6000, control],
        [7400, "comment"],
        [8200, text],
      );
      expect(during.maxItlMs).toBe(2200);
      expect(during.maxEventGapPhase).toBe("during_output");
      expect(during.maxVisibleGapMs).toBe(3200);
      const after = measure([5000, text], [8300, control]);
      expect(after.maxEventGapPhase).toBe("after_output");
      expect(after.maxVisibleGapMs).toBeUndefined();
      const empty = measure([5000, control], [8300, control]);
      expect(empty.maxEventGapPhase).toBe("no_output");
      expect(empty.maxVisibleGapMs).toBeUndefined();
      expect(measure([5000, text]).maxEventGapPhase).toBeUndefined();
    }
  });

  test("computes 7-stage latency waterfall, fake-streaming detection, percentiles, CER/WER & 512px anti-downscale PNG", () => {
    const wf = computeLatencyWaterfall({
      protocol: "anthropic-messages",
      ttfbMs: 30,
      ttftMs: 50,
      totalMs: 350,
      usage: { inputTokens: 100, outputTokens: 60, reasoningTokens: 20 },
      frames: [
        {
          seq: 1,
          receivedAtMs: 50,
          deltaMs: 50,
          byteLength: 64,
          event: "content_block_delta",
          data: JSON.stringify({
            type: "content_block_delta",
            delta: { type: "thinking_delta", thinking: "Step 1" },
          }),
          isComment: false,
        },
        {
          seq: 2,
          receivedAtMs: 150,
          deltaMs: 100,
          byteLength: 64,
          event: "content_block_delta",
          data: JSON.stringify({
            type: "content_block_delta",
            delta: { type: "text_delta", text: "Answer part 1 " },
          }),
          isComment: false,
        },
        {
          seq: 3,
          receivedAtMs: 250,
          deltaMs: 100,
          byteLength: 64,
          event: "content_block_delta",
          data: JSON.stringify({
            type: "content_block_delta",
            delta: { type: "text_delta", text: "Answer part 2" },
          }),
          isComment: false,
        },
      ],
      outputTextLength: 27,
    });
    expect(wf.ttfrMs).toBe(50);
    expect(wf.ttfcMs).toBe(150);
    expect(wf.thinkingDurationMs).toBe(100);
    expect(wf.decodeDurationMs).toBe(200);
    // Visible-only decode TPS: (60 output - 20 reasoning) / 0.2s = 200 tok/s
    expect(wf.decodeTps).toBe(200);
    expect(wf.e2eTps).toBe(171.43);
    expect(wf.fakeStreamingDetected).toBe(false);

    const fakeWf = computeLatencyWaterfall({
      protocol: "openai-chat",
      ttfbMs: 185,
      ttftMs: 190,
      totalMs: 200,
      usage: { inputTokens: 20, outputTokens: 80 },
      frames: [
        {
          seq: 1,
          receivedAtMs: 190,
          deltaMs: 190,
          byteLength: 240,
          data: JSON.stringify({
            choices: [{ delta: { content: "A".repeat(200) } }],
          }),
          isComment: false,
        },
      ],
      outputTextLength: 200,
    });
    expect(fakeWf.fakeStreamingDetected).toBe(true);

    // Single reasoning-summary frame + tiny 3-char visible answer ("S24") must NOT trigger fake streaming
    const reasoningShortAnswerWf = computeLatencyWaterfall({
      protocol: "openai-chat",
      ttfbMs: 5925,
      ttftMs: 5926,
      totalMs: 7485,
      usage: { inputTokens: 6041, outputTokens: 60, reasoningTokens: 58 },
      frames: [
        {
          seq: 0,
          receivedAtMs: 5926,
          deltaMs: 5926,
          byteLength: 120,
          data: JSON.stringify({
            choices: [{ delta: { content: "", role: "assistant" } }],
          }),
          isComment: false,
        },
        {
          seq: 1,
          receivedAtMs: 7165,
          deltaMs: 1239,
          byteLength: 320,
          data: JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content:
                    "**Identified rule twenty-five**\nRetrieved subsystem S24 from rule twenty-five because the text explicitly defines it as the component enforcing deterministic wire logging and strict validation.",
                },
              },
            ],
          }),
          isComment: false,
        },
        {
          seq: 2,
          receivedAtMs: 7165,
          deltaMs: 0,
          byteLength: 90,
          data: JSON.stringify({
            choices: [{ delta: { content: "S24" } }],
          }),
          isComment: false,
        },
      ],
      outputTextLength: 196,
    });
    expect(reasoningShortAnswerWf.fakeStreamingDetected).toBe(false);

    // Reasoning-only single-frame chunk (0 visible chars) must NOT trigger fake streaming
    const reasoningOnlyChunkWf = computeLatencyWaterfall({
      protocol: "openai-chat",
      ttfbMs: 1900,
      ttftMs: 1900,
      totalMs: 2000,
      usage: { inputTokens: 100, outputTokens: 60, reasoningTokens: 60 },
      frames: [
        {
          seq: 0,
          receivedAtMs: 1900,
          deltaMs: 1900,
          byteLength: 300,
          data: JSON.stringify({
            choices: [{ delta: { reasoning_content: "T".repeat(250) } }],
          }),
          isComment: false,
        },
      ],
      outputTextLength: 250,
    });
    expect(reasoningOnlyChunkWf.fakeStreamingDetected).toBe(false);

    // Gemini mixed chunk (long thought + 3-char visible answer) must NOT trigger fake streaming
    const geminiMixedShortWf = computeLatencyWaterfall({
      protocol: "gemini-generate",
      ttfbMs: 1900,
      ttftMs: 1900,
      totalMs: 2000,
      usage: { inputTokens: 100, outputTokens: 50, reasoningTokens: 48 },
      frames: [
        {
          seq: 0,
          receivedAtMs: 1900,
          deltaMs: 1900,
          byteLength: 300,
          data: JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { thought: true, text: "R".repeat(200) },
                    { text: "S24" },
                  ],
                },
              },
            ],
          }),
          isComment: false,
        },
      ],
      outputTextLength: 203,
    });
    expect(geminiMixedShortWf.fakeStreamingDetected).toBe(false);

    // True buffered thinking model (1 reasoning frame + 1 buffered 200-char visible frame near totalMs) MUST still trigger fake streaming
    const bufferedThinkingWf = computeLatencyWaterfall({
      protocol: "openai-chat",
      ttfbMs: 4900,
      ttftMs: 4900,
      totalMs: 5000,
      usage: { inputTokens: 100, outputTokens: 120, reasoningTokens: 40 },
      frames: [
        {
          seq: 0,
          receivedAtMs: 4900,
          deltaMs: 4900,
          byteLength: 200,
          data: JSON.stringify({
            choices: [{ delta: { reasoning_content: "T".repeat(150) } }],
          }),
          isComment: false,
        },
        {
          seq: 1,
          receivedAtMs: 4920,
          deltaMs: 20,
          byteLength: 260,
          data: JSON.stringify({
            choices: [{ delta: { content: "A".repeat(200) } }],
          }),
          isComment: false,
        },
      ],
      outputTextLength: 350,
    });
    expect(bufferedThinkingWf.fakeStreamingDetected).toBe(true);

    // Multi-frame reasoning stream (3+ frames) + 1 visible frame near totalMs is NOT buffered fake streaming
    const streamedThinkingWf = computeLatencyWaterfall({
      protocol: "openai-chat",
      ttfbMs: 4500,
      ttftMs: 4500,
      totalMs: 5000,
      usage: { inputTokens: 100, outputTokens: 120, reasoningTokens: 40 },
      frames: [
        {
          seq: 0,
          receivedAtMs: 4500,
          deltaMs: 4500,
          byteLength: 80,
          data: JSON.stringify({
            choices: [{ delta: { reasoning_content: "step 1" } }],
          }),
          isComment: false,
        },
        {
          seq: 1,
          receivedAtMs: 4700,
          deltaMs: 200,
          byteLength: 80,
          data: JSON.stringify({
            choices: [{ delta: { reasoning_content: "step 2" } }],
          }),
          isComment: false,
        },
        {
          seq: 2,
          receivedAtMs: 4950,
          deltaMs: 250,
          byteLength: 240,
          data: JSON.stringify({
            choices: [{ delta: { content: "A".repeat(150) } }],
          }),
          isComment: false,
        },
      ],
      outputTextLength: 162,
    });
    expect(streamedThinkingWf.fakeStreamingDetected).toBe(false);

    const dist = computeLatencyDistribution([10, 20, 30, 40, 100]);
    expect(dist.minMs).toBe(10);
    expect(dist.p50Ms).toBe(30);
    expect(dist.p95Ms).toBe(100);
    expect(dist.stddevMs).toBeGreaterThan(30);

    const exact = computeAudioErrorRates(
      "Hello world test.",
      "hello world test",
    );
    expect(exact.cer).toBe(0);
    expect(exact.wer).toBe(0);
    const noisy = computeAudioErrorRates(
      "LLMCheck audio synthesis verification.",
      "completely unrelated",
    );
    expect(noisy.cer).toBeGreaterThan(0.5);

    const hiRes = createAntiDownscalePng("K7X9", 512);
    const check = validateImageBytes(hiRes);
    expect(check.valid).toBe(true);
    expect(check.width).toBe(512);
    expect(check.height).toBe(512);
  });

  test("serializes advanced protocol parameters, multimodal PDF/audio parts, built-in tools, redacted_thinking roundtrip, and parses server tools & citations", () => {
    const pdfBytes = createTestPdfBytes("PDF-A1B2");
    const pdfText = new TextDecoder("ascii").decode(pdfBytes);
    expect(pdfText.startsWith("%PDF-1.4\n")).toBe(true);
    expect(pdfText).toContain("PDF-A1B2");
    expect(pdfText).toContain("xref");
    expect(pdfText.trim().endsWith("%%EOF")).toBe(true);
    const pdfB64 = Buffer.from(pdfBytes).toString("base64");

    // 1. OpenAI Chat: max_completion_tokens, Azure api-key, stop, penalties, parallel_tool_calls, file/PDF, web_search_options
    const chatBuilt = buildOpenAiChatRequest(
      "https://res.openai.azure.com/openai/deployments/o3?api-version=2024-10-21",
      "az-key-secret",
      {
        protocol: "openai-chat",
        model: "o3",
        authScheme: "api-key",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Read PDF" },
              {
                type: "document_base64",
                mimeType: "application/pdf",
                filename: "doc.pdf",
                data: pdfB64,
              },
            ],
          },
        ],
        maxTokens: 256,
        maxTokensField: "auto",
        stop: ["END"],
        frequencyPenalty: 0.2,
        presencePenalty: 0.3,
        n: 1,
        serviceTier: "auto",
        parallelToolCalls: false,
        tools: [
          { name: "ping", description: "ping", parameters: { type: "object" } },
        ],
        toolChoice: "required",
        builtInTools: [{ type: "web_search" }],
      },
    );
    expect(chatBuilt.url).toBe(
      "https://res.openai.azure.com/openai/deployments/o3/chat/completions?api-version=2024-10-21",
    );
    expect(chatBuilt.headers["api-key"]).toBe("az-key-secret");
    expect(chatBuilt.body.max_completion_tokens).toBe(256);
    expect(chatBuilt.body.max_tokens).toBeUndefined();
    expect(chatBuilt.body.stop).toEqual(["END"]);
    expect(chatBuilt.body.parallel_tool_calls).toBe(false);
    expect(chatBuilt.body.web_search_options).toEqual({});
    const chatParsed = parseOpenAiChatJson(
      200,
      JSON.stringify({
        choices: [
          {
            message: {
              content: "Cited answer",
              annotations: [
                {
                  type: "url_citation",
                  url_citation: {
                    url: "https://example.com",
                    title: "Example",
                  },
                },
              ],
            },
            finish_reason: "stop",
          },
        ],
      }),
      {},
      { totalMs: 10 },
    );
    expect(chatParsed.citations).toEqual([
      { url: "https://example.com", title: "Example" },
    ]);

    // 2. OpenAI Responses: built-in tools, input_file, logprobs + include merge, serverToolUses & citations
    const respBuilt = buildOpenAiResponsesRequest(
      "https://api.openai.com",
      "sk-test",
      {
        protocol: "openai-responses",
        model: "gpt-5",
        messages: [
          {
            role: "user",
            content: [
              {
                type: "document_base64",
                mimeType: "application/pdf",
                data: pdfB64,
              },
            ],
          },
        ],
        thinking: { enabled: true, effort: "medium" },
        logprobs: true,
        topLogprobs: 3,
        builtInTools: [{ type: "web_search" }, { type: "code_execution" }],
      },
    );
    expect(respBuilt.body.include).toEqual([
      "reasoning.encrypted_content",
      "message.output_text.logprobs",
    ]);
    expect(respBuilt.body.tools).toEqual([
      { type: "web_search_preview" },
      { type: "code_interpreter", container: { type: "auto" } },
    ]);
    const respParsed = parseOpenAiResponsesJson(
      200,
      JSON.stringify({
        id: "resp_1",
        status: "completed",
        output: [
          { type: "web_search_call", id: "ws_1", status: "completed" },
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: "Result",
                annotations: [{ url: "https://example.org", title: "Org" }],
                logprobs: [{ token: "Result", logprob: -0.1 }],
              },
            ],
          },
        ],
      }),
      {},
      { totalMs: 12 },
    );
    expect(respParsed.serverToolUses).toHaveLength(1);
    expect(respParsed.citations).toHaveLength(1);
    expect(respParsed.logprobs?.[0]?.token).toBe("Result");

    // 3. Anthropic Messages: stop_sequences, required -> any + disable_parallel_tool_use, redacted_thinking roundtrip, web_search_20250305
    const antParsed = parseAnthropicMessagesJson(
      200,
      JSON.stringify({
        id: "msg_1",
        content: [
          { type: "redacted_thinking", data: "opaque_blob_123" },
          { type: "server_tool_use", id: "stu_1", name: "web_search" },
          {
            type: "text",
            text: "Hello",
            citations: [{ url: "https://anthropic.com", title: "Anthropic" }],
          },
        ],
        stop_reason: "end_turn",
      }),
      {},
      { totalMs: 15 },
    );
    expect(antParsed.redactedThinking).toBe("opaque_blob_123");
    expect(antParsed.serverToolUses?.[0]?.name).toBe("web_search");
    expect(antParsed.citations?.[0]?.url).toBe("https://anthropic.com");
    const antFollowup = buildAnthropicMessagesRequest(
      "https://api.anthropic.com",
      "sk-ant",
      {
        protocol: "anthropic-messages",
        model: "claude-opus-4-6",
        messages: [
          { role: "user", content: "hi" },
          assistantMessage(antParsed),
          {
            role: "user",
            content: [{ type: "document_base64", data: pdfB64 }],
          },
        ],
        stop: ["HALT"],
        tools: [
          { name: "ping", description: "ping", parameters: { type: "object" } },
        ],
        toolChoice: "required",
        parallelToolCalls: false,
        builtInTools: [{ type: "web_search" }],
      },
    );
    expect(antFollowup.body.stop_sequences).toEqual(["HALT"]);
    expect(antFollowup.body.tool_choice).toEqual({
      type: "any",
      disable_parallel_tool_use: true,
    });
    const antAssistantTurn = (
      antFollowup.body.messages as Array<{ content: unknown[] }>
    )[1]!;
    expect(antAssistantTurn.content).toContainEqual({
      type: "redacted_thinking",
      data: "opaque_blob_123",
    });

    // 4. Gemini Generate: stopSequences, seed, responseLogprobs, googleSearch, codeExecution, groundingMetadata
    const gemBuilt = buildGeminiGenerateRequest(
      "https://generativelanguage.googleapis.com",
      "gem-key",
      {
        protocol: "gemini-generate",
        model: "gemini-2.5-pro",
        messages: [
          {
            role: "user",
            content: [{ type: "document_base64", data: pdfB64 }],
          },
        ],
        stop: ["STOP_HERE"],
        seed: 7,
        logprobs: true,
        topLogprobs: 4,
        tools: [
          { name: "ping", description: "ping", parameters: { type: "object" } },
        ],
        toolChoice: "required",
        builtInTools: [{ type: "web_search" }, { type: "code_execution" }],
      },
    );
    expect(gemBuilt.body.generationConfig).toMatchObject({
      stopSequences: ["STOP_HERE"],
      seed: 7,
      responseLogprobs: true,
      logprobs: 4,
    });
    expect(gemBuilt.body.toolConfig).toEqual({
      functionCallingConfig: { mode: "ANY" },
    });
    expect(gemBuilt.body.tools).toContainEqual({ googleSearch: {} });
    expect(gemBuilt.body.tools).toContainEqual({ codeExecution: {} });
    const gemParsed = parseGeminiGenerateJson(
      200,
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                { executableCode: { language: "PYTHON", code: "print(1)" } },
                { text: "1" },
              ],
            },
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: "https://google.com", title: "Google" } },
              ],
            },
            logprobsResult: {
              chosenCandidates: [{ token: "1", logProbability: -0.02 }],
            },
            finishReason: "STOP",
          },
        ],
      }),
      {},
      { totalMs: 11 },
    );
    expect(gemParsed.serverToolUses?.[0]?.type).toBe("code_execution");
    expect(gemParsed.citations?.[0]?.url).toBe("https://google.com");
    expect(gemParsed.logprobs?.[0]?.token).toBe("1");
  });

  test("regression: Responses input_audio/include merge, Anthropic SSE server_tool_use isolation & ordered redacted_thinking, Veo LRO path-traversal/auth guard, and WS timeout", async () => {
    // 1. Responses input_audio nested contract & extraBody.include merge
    const respBuilt = buildOpenAiResponsesRequest(
      "https://api.openai.com",
      "sk-test",
      {
        protocol: "openai-responses",
        model: "gpt-5",
        messages: [
          {
            role: "user",
            content: [
              { type: "audio_base64", mimeType: "audio/wav", data: "AAAA" },
            ],
          },
        ],
        thinking: { enabled: true, effort: "low" },
        logprobs: true,
        extraBody: { include: ["file_search_call.results"] },
      },
    );
    expect(respBuilt.body.input).toEqual([
      {
        role: "user",
        content: [
          { type: "input_audio", input_audio: { data: "AAAA", format: "wav" } },
        ],
      },
    ]);
    expect(respBuilt.body.include).toEqual([
      "reasoning.encrypted_content",
      "message.output_text.logprobs",
      "file_search_call.results",
    ]);

    // 2. Anthropic SSE server_tool_use input_json_delta must NOT fabricate client toolCalls,
    //    and interleaved thinking + redacted_thinking must preserve exact order on replay
    const antSse = parseAnthropicMessagesSse({
      statusCode: 200,
      frames: [
        {
          event: "message_start",
          data: JSON.stringify({
            type: "message_start",
            message: {
              id: "msg_st",
              model: "claude-opus-4-6",
              usage: { input_tokens: 10 },
            },
          }),
          isComment: false,
        },
        {
          event: "content_block_start",
          data: JSON.stringify({
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "redacted_thinking",
              data: "redacted_first",
            },
          }),
          isComment: false,
        },
        {
          event: "content_block_stop",
          data: JSON.stringify({ type: "content_block_stop", index: 0 }),
          isComment: false,
        },
        {
          event: "content_block_start",
          data: JSON.stringify({
            type: "content_block_start",
            index: 1,
            content_block: { type: "thinking", thinking: "" },
          }),
          isComment: false,
        },
        {
          event: "content_block_delta",
          data: JSON.stringify({
            type: "content_block_delta",
            index: 1,
            delta: { type: "thinking_delta", thinking: "step2" },
          }),
          isComment: false,
        },
        {
          event: "content_block_delta",
          data: JSON.stringify({
            type: "content_block_delta",
            index: 1,
            delta: { type: "signature_delta", signature: "sig_second" },
          }),
          isComment: false,
        },
        {
          event: "content_block_stop",
          data: JSON.stringify({ type: "content_block_stop", index: 1 }),
          isComment: false,
        },
        {
          event: "content_block_start",
          data: JSON.stringify({
            type: "content_block_start",
            index: 2,
            content_block: {
              type: "server_tool_use",
              id: "srv_1",
              name: "web_search",
            },
          }),
          isComment: false,
        },
        {
          event: "content_block_delta",
          data: JSON.stringify({
            type: "content_block_delta",
            index: 2,
            delta: {
              type: "input_json_delta",
              partial_json: '{"query":"test"}',
            },
          }),
          isComment: false,
        },
        {
          event: "content_block_stop",
          data: JSON.stringify({ type: "content_block_stop", index: 2 }),
          isComment: false,
        },
        {
          event: "content_block_start",
          data: JSON.stringify({
            type: "content_block_start",
            index: 3,
            content_block: { type: "text", text: "" },
          }),
          isComment: false,
        },
        {
          event: "content_block_delta",
          data: JSON.stringify({
            type: "content_block_delta",
            index: 3,
            delta: { type: "text_delta", text: "Done" },
          }),
          isComment: false,
        },
        {
          event: "content_block_stop",
          data: JSON.stringify({ type: "content_block_stop", index: 3 }),
          isComment: false,
        },
        {
          event: "message_delta",
          data: JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 5 },
          }),
          isComment: false,
        },
        {
          event: "message_stop",
          data: JSON.stringify({ type: "message_stop" }),
          isComment: false,
        },
      ],
      utf8Corrupted: false,
      invalidJsonFrames: 0,
      abortedEarly: false,
      rawBodyText: "",
      headers: {},
      totalMs: 20,
    });
    expect(antSse.toolCalls).toEqual([]);
    expect(antSse.serverToolUses).toHaveLength(1);
    const replay = buildAnthropicMessagesRequest(
      "https://api.anthropic.com",
      "sk-ant",
      {
        protocol: "anthropic-messages",
        model: "claude-opus-4-6",
        messages: [
          { role: "user", content: "q" },
          assistantMessage(antSse),
          { role: "user", content: "next" },
        ],
      },
    );
    const replayAssistant = (
      replay.body.messages as Array<{ content: unknown[] }>
    )[1]!;
    expect(replayAssistant.content.slice(0, 2)).toEqual([
      { type: "redacted_thinking", data: "redacted_first" },
      { type: "thinking", thinking: "step2", signature: "sig_second" },
    ]);

    // 3. Gemini Veo LRO rejects path-traversal operation names
    const badOpServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({
          name: "../../r/other_route/v1/models",
          done: false,
        });
      },
    });
    try {
      const veo = await callVideoGenerationAsync({
        baseUrl: `${badOpServer.url.origin}/r/routeA`,
        apiKey: "gem-secret",
        protocol: "gemini-generate",
        model: "veo-2.0-generate-001",
        prompt: "test",
        pollIntervalMs: 10,
        pollTimeoutMs: 500,
      });
      expect(veo.statusCode).toBe(502);
      expect(veo.error).toContain("unsafe operation name");
    } finally {
      badOpServer.stop(true);
    }

    // 4. Realtime WebSocket probe must fail on timeout if server sends only setupComplete and hangs
    const hangWs = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req)) return undefined;
        return new Response("upgrade required", { status: 426 });
      },
      websocket: {
        message(ws, msg) {
          if (String(msg).includes('"setup"')) {
            ws.send(JSON.stringify({ setupComplete: {} }));
          }
        },
      },
    });
    try {
      const wsRes = await callRealtimeWebSocketProbe({
        baseUrl: hangWs.url.origin,
        apiKey: "gem-key",
        protocol: "gemini-generate",
        model: "gemini-2.5-flash",
        timeoutMs: 150,
      });
      expect(wsRes.error).toContain("timed out waiting for model response");
    } finally {
      hangWs.stop(true);
    }
  });

  test("classifies mid-stream client timeouts separately from gateway header/idle timeouts", () => {
    const baseWire = {
      id: "wire_timeout_1",
      runId: "run_1",
      caseId: "protocol.openai-chat.streaming@gemini-4-argon",
      protocol: "openai-chat" as const,
      traceMode: "compact" as const,
      method: "POST",
      urlRedacted: "https://relay.example.com/v1/chat/completions",
      requestHeaders: {},
      requestBodyPreview: "",
      requestBodyTruncated: false,
      requestByteLength: 200,
      statusCode: 200,
      responseHeaders: { "content-type": "text/event-stream" },
      responseBodyPreview: "",
      responseBodyTruncated: false,
      responseByteLength: 1024,
      timings: {
        startedAtMs: 0,
        completedAtMs: 45_003,
        totalMs: 45_003,
        chunkCount: 7,
        ttfbMs: 5156,
        ttftMs: 5156,
        maxItlMs: 12_150,
      },
      sseStats: {
        isEventStream: true,
        frameCount: 2,
        commentCount: 0,
        hasDoneSentinel: false,
        utf8ReplacementCount: 0,
        invalidJsonFrames: 0,
        stallCount: 2,
        totalStallMs: 20_000,
        abortedByClient: true,
        abortedMidStream: true,
      },
      sseFrames: [
        {
          seq: 0,
          receivedAtMs: 5156,
          deltaMs: 5156,
          data: JSON.stringify({
            choices: [{ delta: { reasoning_content: "Thinking..." } }],
          }),
          isComment: false,
          byteLength: 80,
        },
        {
          seq: 1,
          receivedAtMs: 40_270,
          deltaMs: 35_114,
          data: JSON.stringify({
            choices: [{ delta: { reasoning_content: "Still thinking..." } }],
          }),
          isComment: false,
          byteLength: 90,
        },
      ],
      createdAt: "2026-12-30T07:15:00Z",
    };

    // Active HTTP 200 SSE stream aborted by client total timeout while frames were still arriving
    const activeAbort = diagnoseResponseIssue({
      protocol: "openai-chat",
      wire: baseWire,
      networkError: "Request timeout",
    });
    expect(activeAbort?.stage).toBe("stream_mid_body");
    expect(activeAbort?.category).toBe("CLIENT_BUDGET_OR_ABORT");
    expect(activeAbort?.owner).toBe("client_config");
    expect(activeAbort?.evidence.reasoningOnly).toBe(true);

    // Mid-stream stall where stream went completely silent >= 15s before timeout
    const stalledStream = diagnoseResponseIssue({
      protocol: "openai-chat",
      wire: {
        ...baseWire,
        sseStats: { ...baseWire.sseStats, frameCount: 1 },
        sseFrames: [
          {
            seq: 0,
            receivedAtMs: 5000,
            deltaMs: 5000,
            data: JSON.stringify({ choices: [{ delta: { content: "Hi" } }] }),
            isComment: false,
            byteLength: 60,
          },
        ],
      },
      networkError: "Request timeout",
    });
    expect(stalledStream?.stage).toBe("stream_mid_body");
    expect(stalledStream?.category).toBe("GATEWAY_IDLE_TIMEOUT");
    expect(stalledStream?.owner).toBe("relay_gateway");

    // HTTP 200 headers arrived, 0 frames before timeout
    const noFirstToken = diagnoseResponseIssue({
      protocol: "openai-chat",
      wire: {
        ...baseWire,
        sseStats: { ...baseWire.sseStats, frameCount: 0 },
        sseFrames: [],
      },
      networkError: "Request timeout",
    });
    expect(noFirstToken?.stage).toBe("stream_first_token");
    expect(noFirstToken?.category).toBe("GATEWAY_IDLE_TIMEOUT");

    // Compact 500-frame truncated active stream with uncapped timings.lastFrameAtMs stays CLIENT_BUDGET_OR_ABORT
    const compactTruncated = diagnoseResponseIssue({
      protocol: "openai-chat",
      wire: {
        ...baseWire,
        timings: { ...baseWire.timings, lastFrameAtMs: 43_500 },
        sseStats: { ...baseWire.sseStats, frameCount: 800 },
        // Only early frame stored (simulating 500-frame compact cap)
        sseFrames: [
          {
            seq: 0,
            receivedAtMs: 5156,
            deltaMs: 5156,
            data: JSON.stringify({
              choices: [{ delta: { reasoning_content: "Early thought..." } }],
            }),
            isComment: false,
            byteLength: 80,
          },
        ],
      },
      networkError: "Request timeout",
    });
    expect(compactTruncated?.stage).toBe("stream_mid_body");
    expect(compactTruncated?.category).toBe("CLIENT_BUDGET_OR_ABORT");
    expect(compactTruncated?.owner).toBe("client_config");
    expect(compactTruncated?.evidence.reasoningOnly).toBe(false);

    // No HTTP headers at all -> original http_headers gateway timeout
    const preHeaderTimeout = diagnoseResponseIssue({
      protocol: "openai-chat",
      networkError: "Request timeout",
    });
    expect(preHeaderTimeout?.stage).toBe("http_headers");
    expect(preHeaderTimeout?.category).toBe("GATEWAY_IDLE_TIMEOUT");
    expect(preHeaderTimeout?.owner).toBe("relay_gateway");
  });

  test("matches Gemini 4 element codenames and general Gemini models in pricing catalog", () => {
    // 5cb1e22: canonical, provider-prefixed and case-folded aliases must
    // keep the same input, output and cache rates.
    const flash = {
      inputPerMillionUsd: 0.15,
      outputPerMillionUsd: 0.6,
      cacheReadPerMillionUsd: 0.0375,
      cacheWritePerMillionUsd: 0.15,
    };
    const pro = {
      inputPerMillionUsd: 1.25,
      outputPerMillionUsd: 10,
      cacheReadPerMillionUsd: 0.3125,
      cacheWritePerMillionUsd: 1.25,
    };
    for (const [names, price] of [
      [["3.6-flash", "4-argon", "4-helium", "helium"], flash],
      [
        ["3-pro", "4-carbon", "4-hydrogen", "4-neon", "5-next", "exp-1206"],
        pro,
      ],
    ] as const) {
      for (const name of names) {
        for (const prefix of ["", "google/", "models/"]) {
          const model = prefix + "gemini-" + name;
          expect(getModelPricing(model), model).toEqual(price);
          expect(getModelPricing(model.toUpperCase()), model).toEqual(price);
        }
      }
    }
  });
});

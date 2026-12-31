import { describe, expect, test } from "bun:test";
import type { RequestBodyRewriter } from "@llmcheck/wire-proxy";
import {
  buildAuthHeaders,
  createAntiDownscalePng,
  createProtocolOutputCapRewriter,
  createTestPngBytes,
  effectiveInputTokens,
  estimateCostUsd,
  extractUsageFromWires,
  getProtocolAdapter,
  hasCompletePngChunks,
  listProtocolAdapters,
  mergeUsage,
  registerProtocolAdapter,
  runCappedSubprocess,
  type ProtocolAdapter,
} from "../src/index.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function encodeJson(value: unknown): Uint8Array<ArrayBuffer> {
  return enc.encode(JSON.stringify(value));
}

describe("ProtocolAdapterRegistry & protocol utilities", () => {
  test("registers all 4 built-in protocol adapters and supports custom registration with cleanup", () => {
    const ids = listProtocolAdapters().map((a) => a.id);
    expect(ids).toContain("openai-chat");
    expect(ids).toContain("openai-responses");
    expect(ids).toContain("anthropic-messages");
    expect(ids).toContain("gemini-generate");

    expect(getProtocolAdapter("openai-chat").defaultAuthScheme).toBe("bearer");
    expect(getProtocolAdapter("openai-responses").defaultAuthScheme).toBe(
      "bearer",
    );
    expect(getProtocolAdapter("anthropic-messages").defaultAuthScheme).toBe(
      "x-api-key",
    );
    expect(getProtocolAdapter("gemini-generate").defaultAuthScheme).toBe(
      "x-goog-api-key",
    );
    expect(() => getProtocolAdapter("nonexistent-protocol")).toThrow(
      /Unknown protocol adapter/,
    );

    const customAdapter: ProtocolAdapter = {
      id: "custom-vendor-v1",
      defaultAuthScheme: "api-key",
      buildRequest: (baseUrl, apiKey, req) => ({
        url: `${baseUrl}/custom/infer`,
        headers: buildAuthHeaders(apiKey, req.authScheme, "api-key", {
          "content-type": "application/json",
        }),
        body: { model: req.model },
      }),
      parseJson: (statusCode, rawBodyText, headers, timings) => ({
        protocol: "openai-chat",
        statusCode,
        ok: statusCode < 400,
        text: rawBodyText,
        toolCalls: [],
        usage: {},
        rawBodyText,
        headers,
        totalMs: timings.totalMs,
        aborted: false,
      }),
      parseSse: (input) => ({
        protocol: "openai-chat",
        statusCode: input.statusCode,
        ok: input.statusCode < 400,
        text: "",
        toolCalls: [],
        usage: {},
        rawBodyText: input.rawBodyText,
        headers: input.headers,
        totalMs: input.totalMs,
        aborted: input.abortedEarly,
      }),
      classifyStreamFrame: (frame, payload) => {
        const text = typeof payload?.chunk === "string" ? payload.chunk : "";
        return {
          hasReasoning: false,
          hasVisible: text.length > 0 && !frame.isComment,
          outputChars: text.length,
        };
      },
      parseWireUsage: (payload) => {
        const cu = payload.custom_usage as
          { in_tok?: number; out_tok?: number } | undefined;
        if (!cu) return null;
        return {
          inputTokens: cu.in_tok,
          outputTokens: cu.out_tok,
          totalTokens: (cu.in_tok ?? 0) + (cu.out_tok ?? 0),
        };
      },
      isCacheExclusiveUsage: () => false,
      estimateFramingTokens: () => 12,
      estimateMultimodalTokens: () => ({
        totalTokens: 0,
        breakdown: { images: 0, pdf: 0, audio: 0 },
      }),
      matchesRequestPath: (pathname) => pathname.endsWith("/custom/infer"),
      capOutputTokens: (body, limit) => ({
        ...body,
        custom_cap: Math.min(
          typeof body.custom_cap === "number" ? body.custom_cap : limit,
          limit,
        ),
      }),
    };

    const unregister = registerProtocolAdapter(customAdapter);
    try {
      expect(getProtocolAdapter("custom-vendor-v1")).toBe(customAdapter);
      expect(
        customAdapter.classifyStreamFrame(
          { data: '{"chunk":"hello"}' },
          { chunk: "hello" },
        ),
      ).toEqual({
        hasReasoning: false,
        hasVisible: true,
        outputChars: 5,
      });

      const wireUsage = extractUsageFromWires([
        {
          protocol: "custom-vendor-v1",
          responseBodyPreview: JSON.stringify({
            custom_usage: { in_tok: 14, out_tok: 6 },
          }),
          sseFrames: [],
        },
      ]);
      expect(wireUsage).toMatchObject({
        inputTokens: 14,
        outputTokens: 6,
        totalTokens: 20,
      });

      const rewriter = createProtocolOutputCapRewriter(32);
      const out = rewriter(
        encodeJson({ model: "m", custom_cap: 100 }),
        "https://relay.example.com/custom/infer",
      );
      expect(out instanceof Uint8Array).toBe(true);
      expect(JSON.parse(dec.decode(out as Uint8Array))).toEqual({
        model: "m",
        custom_cap: 32,
      });
    } finally {
      unregister();
    }

    expect(() => getProtocolAdapter("custom-vendor-v1")).toThrow(
      /Unknown protocol adapter/,
    );
  });

  test("classifyStreamFrame classifies reasoning, visible text, and tool calls across all 4 protocols", () => {
    const chat = getProtocolAdapter("openai-chat");
    expect(
      chat.classifyStreamFrame({
        data: JSON.stringify({
          choices: [{ delta: { reasoning_content: "hmm" } }],
        }),
      }),
    ).toEqual({ hasReasoning: true, hasVisible: false, outputChars: 3 });
    expect(
      chat.classifyStreamFrame({
        data: JSON.stringify({
          choices: [{ delta: { content: "hi" } }],
        }),
      }),
    ).toEqual({ hasReasoning: false, hasVisible: true, outputChars: 2 });
    expect(
      chat.classifyStreamFrame({
        data: JSON.stringify({
          choices: [{ delta: { reasoning_content: "hmm", content: "hi" } }],
        }),
      }),
    ).toEqual({
      hasReasoning: true,
      hasVisible: true,
      outputChars: 5,
      visibleChars: 2,
    });

    const responses = getProtocolAdapter("openai-responses");
    expect(
      responses.classifyStreamFrame({
        data: JSON.stringify({
          type: "response.reasoning_summary_text.delta",
          delta: "plan",
        }),
      }),
    ).toEqual({ hasReasoning: true, hasVisible: false, outputChars: 4 });
    expect(
      responses.classifyStreamFrame({
        data: JSON.stringify({
          type: "response.output_item.done",
          item: { type: "function_call", arguments: '{"a":1}' },
        }),
      }),
    ).toEqual({
      hasReasoning: false,
      hasVisible: true,
      outputChars: 7,
      onlyIfFirstVisible: true,
    });

    const anthropic = getProtocolAdapter("anthropic-messages");
    expect(
      anthropic.classifyStreamFrame({
        data: JSON.stringify({
          type: "content_block_delta",
          delta: { type: "thinking_delta", thinking: "step" },
        }),
      }),
    ).toEqual({ hasReasoning: true, hasVisible: false, outputChars: 4 });
    expect(
      anthropic.classifyStreamFrame({
        data: JSON.stringify({
          type: "content_block_delta",
          delta: { type: "input_json_delta", partial_json: '{"k":' },
        }),
      }),
    ).toEqual({ hasReasoning: false, hasVisible: true, outputChars: 5 });

    const gemini = getProtocolAdapter("gemini-generate");
    expect(
      gemini.classifyStreamFrame({
        data: JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ thought: true, text: "think" }, { text: "ok" }],
              },
            },
          ],
        }),
      }),
    ).toEqual({
      hasReasoning: true,
      hasVisible: true,
      outputChars: 7,
      visibleChars: 2,
    });
  });

  test("extractUsageFromWires reconciles cumulative SSE frames per request and sums across wires", () => {
    const usage = extractUsageFromWires([
      {
        protocol: "anthropic-messages",
        responseBodyPreview: "",
        sseFrames: [
          {
            isComment: false,
            data: '{"message":{"usage":{"input_tokens":20}}}',
          },
          { isComment: false, data: '{"usage":{"output_tokens":1}}' },
          { isComment: false, data: '{"usage":{"output_tokens":3}}' },
        ],
      },
      {
        protocol: "openai-chat",
        responseBodyPreview: JSON.stringify({
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        sseFrames: [],
      },
      {
        protocol: "gemini-generate",
        responseBodyPreview: JSON.stringify({
          usageMetadata: {
            promptTokenCount: 7,
            candidatesTokenCount: 3,
            thoughtsTokenCount: 2,
            totalTokenCount: 12,
          },
        }),
        sseFrames: [],
      },
      {
        // Protocol omitted: should still infer OpenAI Responses nested response.usage
        responseBodyPreview: "",
        sseFrames: [
          {
            isComment: false,
            data: JSON.stringify({
              type: "response.completed",
              response: {
                usage: {
                  input_tokens: 4,
                  output_tokens: 6,
                  input_tokens_details: { cached_tokens: 2 },
                  total_tokens: 10,
                },
              },
            }),
          },
        ],
      },
    ]);

    expect(usage).toEqual({
      inputTokens: 20 + 10 + 7 + 4,
      outputTokens: 3 + 5 + 3 + 6,
      reasoningTokens: 2,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 2,
      totalTokens: 23 + 15 + 12 + 10,
    });
  });

  test("OpenAI Responses inclusive cache_write_tokens does not double-count effectiveInputTokens", () => {
    const usage = extractUsageFromWires([
      {
        protocol: "openai-responses",
        responseBodyPreview: "",
        sseFrames: [
          {
            isComment: false,
            data: JSON.stringify({
              type: "response.completed",
              response: {
                usage: {
                  input_tokens: 8899,
                  input_tokens_details: {
                    cached_tokens: 8000,
                    cache_write_tokens: 834,
                  },
                  output_tokens: 21,
                  total_tokens: 8920,
                },
              },
            }),
          },
        ],
      },
    ]);
    expect(usage).toMatchObject({
      inputTokens: 8899,
      cacheReadInputTokens: 8000,
      cacheCreationInputTokens: 834,
      outputTokens: 21,
      totalTokens: 8920,
    });
    expect(effectiveInputTokens(usage, "openai-responses")).toBe(8899);
    // Even without totalTokens (e.g. Codex SDK turn.completed), inclusive OpenAI Responses stays 8899
    expect(
      effectiveInputTokens(
        {
          inputTokens: 8899,
          cacheReadInputTokens: 8000,
          cacheCreationInputTokens: 834,
          outputTokens: 21,
        },
        "openai-responses",
      ),
    ).toBe(8899);
    // Explicit totalTokens takes precedence over slight counter skew
    expect(
      effectiveInputTokens(
        {
          inputTokens: 1000,
          cacheReadInputTokens: 800,
          cacheCreationInputTokens: 205,
          outputTokens: 50,
          totalTokens: 1050,
        },
        "openai-responses",
      ),
    ).toBe(1000);
    // Inclusive cost must not double-charge cacheCreationInputTokens on top of full inputTokens
    // gpt-5: input=$1.25/M, cacheWrite=$1.25/M, cacheRead=$0.125/M
    // 50k read * 0.125 + 50k write * 1.25 + 0 uncached = $0.06875 (double-charging would be $0.13125)
    expect(
      estimateCostUsd(
        "gpt-5",
        {
          inputTokens: 100_000,
          cacheReadInputTokens: 50_000,
          cacheCreationInputTokens: 50_000,
          outputTokens: 0,
        },
        "openai-responses",
      ),
    ).toBe(0.06875);
    // Model with cacheWrite > input (claude-opus-4-6: input=$5/M, cacheWrite=$6.25/M, cacheRead=$0.5/M)
    // On inclusive openai-responses: 50k read ($0.025) + 50k write ($0.3125) + 0 uncached = $0.3375
    expect(
      estimateCostUsd(
        "claude-opus-4-6",
        {
          inputTokens: 100_000,
          cacheReadInputTokens: 50_000,
          cacheCreationInputTokens: 50_000,
          outputTokens: 0,
        },
        "openai-responses",
      ),
    ).toBe(0.3375);
    // Legacy Opus (claude-opus-4-1: input=$15/M, cacheWrite=$18.75/M, cacheRead=$1.5/M)
    // On inclusive openai-responses: 50k read ($0.075) + 50k write ($0.9375) + 0 uncached = $1.0125
    expect(
      estimateCostUsd(
        "claude-opus-4-1",
        {
          inputTokens: 100_000,
          cacheReadInputTokens: 50_000,
          cacheCreationInputTokens: 50_000,
          outputTokens: 0,
        },
        "openai-responses",
      ),
    ).toBe(1.0125);
  });

  test("createProtocolOutputCapRewriter satisfies RequestBodyRewriter and enforces all 4 protocol rules", () => {
    const rewriter: RequestBodyRewriter = createProtocolOutputCapRewriter(128);

    // 1. OpenAI Chat caps max_tokens & rejects dual max_tokens + max_completion_tokens
    const chatOut = rewriter(
      encodeJson({ model: "gpt-4o", max_tokens: 500 }),
      "https://api.openai.com/v1/chat/completions",
    );
    expect(chatOut instanceof Uint8Array).toBe(true);
    expect(JSON.parse(dec.decode(chatOut as Uint8Array))).toEqual({
      model: "gpt-4o",
      max_tokens: 128,
    });
    const chatConflict = rewriter(
      encodeJson({ model: "gpt-5", max_tokens: 50, max_completion_tokens: 50 }),
      "https://api.openai.com/v1/chat/completions",
    );
    expect(chatConflict instanceof Response).toBe(true);
    expect((chatConflict as Response).status).toBe(400);

    // 2. OpenAI Responses enforces minimum 16 tokens
    const lowRespRewriter = createProtocolOutputCapRewriter(8);
    const respConflict = lowRespRewriter(
      encodeJson({ model: "gpt-5", input: "hi" }),
      "https://api.openai.com/v1/responses",
    );
    expect(respConflict instanceof Response).toBe(true);
    expect((respConflict as Response).status).toBe(400);

    // 3. Anthropic thinking enabled requires cap > 1024 and clamps budget_tokens to cap - 1
    const antLowConflict = rewriter(
      encodeJson({
        model: "claude-opus-4-6",
        max_tokens: 4096,
        thinking: { type: "enabled", budget_tokens: 2048 },
      }),
      "https://api.anthropic.com/v1/messages",
    );
    expect(antLowConflict instanceof Response).toBe(true);
    expect((antLowConflict as Response).status).toBe(400);

    const antHighRewriter = createProtocolOutputCapRewriter(1500);
    const antOk = antHighRewriter(
      encodeJson({
        model: "claude-opus-4-6",
        max_tokens: 4096,
        thinking: { type: "enabled", budget_tokens: 2048 },
      }),
      "https://api.anthropic.com/v1/messages",
    );
    expect(antOk instanceof Uint8Array).toBe(true);
    expect(JSON.parse(dec.decode(antOk as Uint8Array))).toEqual({
      model: "claude-opus-4-6",
      max_tokens: 1500,
      thinking: { type: "enabled", budget_tokens: 1499 },
    });

    // 4. Gemini caps generationConfig.maxOutputTokens & rejects dual config keys
    const gemOut = rewriter(
      encodeJson({ contents: [], generationConfig: { maxOutputTokens: 1000 } }),
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
    );
    expect(gemOut instanceof Uint8Array).toBe(true);
    expect(JSON.parse(dec.decode(gemOut as Uint8Array))).toEqual({
      contents: [],
      generationConfig: { maxOutputTokens: 128 },
    });
    const gemConflict = rewriter(
      encodeJson({ generationConfig: {}, generation_config: {} }),
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent",
    );
    expect(gemConflict instanceof Response).toBe(true);

    // 5. Unknown path passes bytes through untouched
    const raw = encodeJson({ arbitrary: true });
    expect(rewriter(raw, "https://api.openai.com/v1/embeddings")).toBe(raw);
  });

  test("buildAuthHeaders, mergeUsage, hasCompletePngChunks, and runCappedSubprocess behave accurately", async () => {
    expect(buildAuthHeaders("k", undefined, "bearer")).toEqual({
      authorization: "Bearer k",
    });
    expect(buildAuthHeaders("k", "x-api-key", "bearer")).toEqual({
      "x-api-key": "k",
    });
    expect(buildAuthHeaders("k", "api-key", "bearer")).toEqual({
      "api-key": "k",
    });
    expect(buildAuthHeaders("k", undefined, "x-goog-api-key")).toEqual({
      "x-goog-api-key": "k",
    });
    expect(
      buildAuthHeaders("k", "query-key", "x-goog-api-key", {
        "content-type": "application/json",
      }),
    ).toEqual({
      "content-type": "application/json",
    });

    expect(
      mergeUsage(
        { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        { inputTokens: 4, outputTokens: 6, cacheReadInputTokens: 2 },
      ),
    ).toEqual({
      inputTokens: 14,
      outputTokens: 11,
      reasoningTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 2,
      totalTokens: 25,
    });

    const validPng = createTestPngBytes(16, 16);
    expect(hasCompletePngChunks(validPng)).toBe(true);
    expect(hasCompletePngChunks(createAntiDownscalePng("A1", 64))).toBe(true);
    // Truncated PNG missing IEND
    expect(
      hasCompletePngChunks(validPng.subarray(0, validPng.length - 12)),
    ).toBe(false);
    // Corrupted CRC byte
    const badCrc = new Uint8Array(validPng);
    badCrc[badCrc.length - 1] = badCrc[badCrc.length - 1]! ^ 0xff;
    expect(hasCompletePngChunks(badCrc)).toBe(false);

    // runCappedSubprocess caps stdout cleanly without unbounded memory
    const capped = await runCappedSubprocess(
      [process.execPath, "-e", 'process.stdout.write("A".repeat(4096))'],
      { timeoutMs: 3000, maxStdoutBytes: 128 },
    );
    expect(capped.timedOut).toBe(false);
    expect(capped.stdoutTruncated).toBe(true);
    expect(capped.stdout.byteLength).toBe(128);
  });
});

import { describe, expect, test } from "bun:test";
import { ALL_PROTOCOLS } from "@llmcheck/spec";
import { ALPHA_LOWER, ALPHA_NUM, forAll } from "@llmcheck/spec/testing";
import {
  buildAnthropicMessagesRequest,
  buildGeminiGenerateRequest,
  callRealtimeWebSocketProbe,
  computeAudioErrorRates,
  computeLatencyDistribution,
  computeLatencyWaterfall,
  cosineSimilarity,
  createTestPngBytes,
  diagnoseResponseIssue,
  effectiveInputTokens,
  effectiveOutputTokens,
  estimateCostUsd,
  executeRawProtocolRequest,
  l2Norm,
  parseAnthropicMessagesJson,
  parseAnthropicMessagesSse,
  parseGeminiGenerateJson,
  parseGeminiGenerateSse,
  parseOpenAiChatJson,
  parseOpenAiChatSse,
  parseOpenAiResponsesJson,
  parseOpenAiResponsesSse,
  parseRateLimitHeaders,
  parseToolArguments,
  streamFailure,
  validateImageBytes,
} from "../src/index.ts";
import type { NormalizedResponse } from "../src/types.ts";

describe("@llmcheck/protocols property & invariant tests", () => {
  test("INV-06: all 8 JSON/SSE protocol parsers are total on arbitrary JSON values and parseToolArguments rejects non-objects", () => {
    forAll(
      { name: "INV-06 parser totality", seed: 0x2006, trials: 200 },
      (rng) => {
        const val = rng.jsonValue(3);
        const raw = rng.bool(0.15)
          ? `{broken_${rng.string(ALPHA_NUM, 1, 10)}`
          : JSON.stringify(val);
        const status = rng.pick([200, 400, 429, 500]);

        const jsonParsers = [
          parseOpenAiChatJson,
          parseOpenAiResponsesJson,
          parseAnthropicMessagesJson,
          parseGeminiGenerateJson,
        ];
        for (const parser of jsonParsers) {
          const res = parser(status, raw, {}, { totalMs: 12 });
          expect(typeof res.ok).toBe("boolean");
          expect(typeof res.text).toBe("string");
          expect(Array.isArray(res.toolCalls)).toBe(true);
        }

        const frames = [
          {
            event: rng.bool(0.5) ? "message_start" : undefined,
            data: raw,
            isComment: false,
          },
          { data: "[DONE]", isComment: false },
        ];
        const sseParams = {
          statusCode: status,
          frames,
          utf8Corrupted: false,
          invalidJsonFrames: 0,
          hasDoneSentinel: true,
          abortedEarly: false,
          rawBodyText: raw,
          headers: {},
          totalMs: 15,
        };
        for (const sseParser of [
          parseOpenAiChatSse,
          parseOpenAiResponsesSse,
          parseAnthropicMessagesSse,
          parseGeminiGenerateSse,
        ]) {
          const res = sseParser(sseParams);
          expect(typeof res.ok).toBe("boolean");
          expect(typeof res.text).toBe("string");
          expect(Array.isArray(res.toolCalls)).toBe(true);
        }

        // parseToolArguments MUST accept ONLY plain JSON objects (reject null, arrays, numbers, strings, booleans)
        const isPlainObj =
          val !== null &&
          typeof val === "object" &&
          !Array.isArray(val) &&
          raw === JSON.stringify(val);
        const { parsed: parsedArgs, jsonValid } = parseToolArguments(raw);
        expect(jsonValid).toBe(isPlainObj);
        if (jsonValid) {
          expect(parsedArgs).toBeDefined();
          expect(typeof parsedArgs).toBe("object");
          expect(parsedArgs).not.toBeNull();
          expect(Array.isArray(parsedArgs)).toBe(false);
        } else {
          expect(parsedArgs).toBeUndefined();
        }

        // computeLatencyWaterfall must also be total across all 4 protocols on arbitrary SSE frame JSON
        for (const p of [
          "openai-chat",
          "openai-responses",
          "anthropic-messages",
          "gemini-generate",
        ] as const) {
          const wf = computeLatencyWaterfall({
            protocol: p,
            totalMs: 100,
            usage: {},
            frames: [
              {
                seq: 0,
                receivedAtMs: 10,
                deltaMs: 10,
                data: raw,
                isComment: false,
                byteLength: raw.length,
              },
            ],
            outputTextLength: 0,
          });
          expect(wf.totalMs).toBeGreaterThan(0);
        }
      },
    );
  });

  test("INV-06b: Responses resolves either function-call identifier and takes authoritative done arguments", () => {
    const item = {
      id: "fc_item_1",
      call_id: "call_abc",
      type: "function_call",
      name: "lookup_rate",
    };
    const expected = { currency: "USD" };
    const complete = JSON.stringify(expected);
    const prefixes = Array.from({ length: complete.length }, (_, i) =>
      complete.slice(0, i + 1),
    );
    // A complete but stale delta is longer than the authoritative final value.
    for (const delta of [...prefixes, '{"currency":"STALE"}']) {
      for (const reference of [
        { item_id: item.id },
        { call_id: item.call_id },
      ]) {
        const events = [
          { type: "response.created", response: { id: "r" } },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...item, arguments: "" },
          },
          {
            type: "response.function_call_arguments.delta",
            output_index: 0,
            ...reference,
            delta,
          },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: { ...item, arguments: complete },
          },
          {
            type: "response.completed",
            response: {
              id: "r",
              status: "completed",
              usage: { input_tokens: 10, output_tokens: 5 },
            },
          },
        ];
        const response = parseOpenAiResponsesSse({
          statusCode: 200,
          frames: events.map((e) => ({
            event: e.type,
            data: JSON.stringify(e),
            isComment: false,
          })),
          utf8Corrupted: false,
          invalidJsonFrames: 0,
          abortedEarly: false,
          rawBodyText: "",
          headers: {},
          totalMs: 30,
        });
        expect(streamFailure(response)).toBeUndefined();
        expect(response.toolCalls).toHaveLength(1);
        expect(response.toolCalls[0]).toMatchObject({
          id: item.call_id,
          name: item.name,
          argumentsParsed: expected,
        });
      }
    }
  });

  test("INV-06b: Anthropic output_config, Gemini /v1 strip, pre-aborted WS and corrupt images", async () => {
    // Anthropic JSON schema uses output_config.format
    const antReq = buildAnthropicMessagesRequest(
      "https://relay.example.com/v1",
      "sk-ant-test",
      {
        protocol: "anthropic-messages",
        model: "claude-opus-4-6",
        messages: [{ role: "user", content: "hi" }],
        responseJsonSchema: {
          name: "answer",
          schema: { type: "object", properties: { ok: { type: "boolean" } } },
        },
      },
    );
    expect(antReq.body.output_config).toEqual({
      format: {
        type: "json_schema",
        schema: { type: "object", properties: { ok: { type: "boolean" } } },
      },
    });

    // Gemini URL strips trailing /v1 before /v1beta
    const gemReq = buildGeminiGenerateRequest(
      "https://relay.example.com/v1",
      "AIzaTestKey1234567890",
      {
        protocol: "gemini-generate",
        model: "gemini-3-pro",
        messages: [{ role: "user", content: "hi" }],
      },
    );
    expect(gemReq.url).toBe(
      "https://relay.example.com/v1beta/models/gemini-3-pro:generateContent",
    );

    // Pre-aborted WebSocket probe returns cleanly without ReferenceError
    const ac = new AbortController();
    ac.abort();
    const wsRes = await callRealtimeWebSocketProbe({
      baseUrl: "http://127.0.0.1:1",
      apiKey: "sk-test",
      model: "gpt-4o-realtime",
      signal: ac.signal,
    });
    expect(wsRes.connected).toBe(false);
    expect(wsRes.error).toContain("Aborted");

    // Malformed image headers.
    // PNG magic with bogus chunk type instead of IHDR
    const fakePng = new Uint8Array(32);
    fakePng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    fakePng.set([0, 0, 0, 13, 0x58, 0x58, 0x58, 0x58], 8);
    expect(validateImageBytes(fakePng).valid).toBe(false);
    // JPEG magic without SOF/EOI
    const fakeJpeg = new Uint8Array(32);
    fakeJpeg.set([0xff, 0xd8, 0xff, 0xe0], 0);
    expect(validateImageBytes(fakeJpeg).valid).toBe(false);
    // GIF89a with zero dimensions
    const fakeGif = new Uint8Array(32);
    fakeGif.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0], 0);
    expect(validateImageBytes(fakeGif).valid).toBe(false);
    // RIFF....WEBP without VP8/VP8L/VP8X chunk
    const fakeWebp = new Uint8Array(32);
    fakeWebp.set(
      [
        0x52, 0x49, 0x46, 0x46, 24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x4a, 0x55,
        0x4e, 0x4b,
      ],
      0,
    );
    expect(validateImageBytes(fakeWebp).valid).toBe(false);
  });

  test.each([
    [1, 1],
    [16, 16],
    [17, 7],
  ] as const)(
    "INV-06b: a %i×%i PNG is valid only when complete and intact",
    (width, height) => {
      const png = createTestPngBytes(width, height);
      expect(validateImageBytes(png)).toMatchObject({
        valid: true,
        format: "png",
        width,
        height,
      });
      for (let end = 0; end < png.length; end++) {
        expect(
          validateImageBytes(png.subarray(0, end)).valid,
          `prefix of ${end} bytes`,
        ).toBe(false);
      }
      // The modified IHDR still has plausible dimensions but a bad checksum.
      png[19] = width + 1;
      expect(validateImageBytes(png).valid).toBe(false);
    },
  );

  test("INV-07: Anthropic thinking budget invariant max_tokens > thinking.budget_tokens >= 1024 holds even with adversarial extraBody", () => {
    forAll(
      {
        name: "INV-07 Anthropic max_tokens > budget_tokens",
        seed: 0x2007,
        trials: 300,
      },
      (rng) => {
        const maxTokens = rng.bool(0.2) ? undefined : rng.int(-50, 16_000);
        const budgetTokens = rng.bool(0.2) ? undefined : rng.int(0, 12_000);
        const extraBody: Record<string, unknown> = {};
        if (rng.bool(0.5)) {
          extraBody.max_tokens = rng.int(1, 2000);
        }
        if (rng.bool(0.4)) {
          extraBody.thinking = {
            type: "enabled",
            budget_tokens: rng.int(100, 10_000),
          };
        }

        const req = buildAnthropicMessagesRequest(
          "https://relay.example.com",
          "sk-ant-test",
          {
            protocol: "anthropic-messages",
            model: "claude-opus-4-6",
            messages: [{ role: "user", content: "solve" }],
            maxTokens,
            thinking: { enabled: true, budgetTokens },
            extraBody,
          },
        );
        const body = req.body as {
          max_tokens: number;
          thinking?: { type: string; budget_tokens?: number };
        };
        expect(body.thinking?.type).toBe("enabled");
        expect(body.thinking?.budget_tokens).toBeGreaterThanOrEqual(1024);
        expect(body.max_tokens).toBeGreaterThan(body.thinking!.budget_tokens!);
      },
    );
  });

  test("INV-09: billing & usage math is non-negative, immune to negative/NaN tokens, and monotonic with protocol-aware cache rates", () => {
    const models = [
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "claude-haiku-4-5",
      "gpt-5",
      "gpt-5-mini",
      "gemini-3-pro",
      "gemini-3-flash",
      "deepseek-r1",
    ];
    const protocols = [
      "openai-chat",
      "openai-responses",
      "anthropic-messages",
      "gemini-generate",
    ] as const;

    forAll(
      {
        name: "INV-09 billing monotonicity & safety",
        seed: 0x2009,
        trials: 300,
      },
      (rng) => {
        const model = rng.pick(models);
        const protocol = rng.pick(protocols);
        const inTok = rng.int(0, 100_000);
        const outTok = rng.int(0, 50_000);
        const cacheRead = rng.int(
          0,
          protocol === "anthropic-messages" ? 50_000 : inTok,
        );
        const cacheWrite =
          protocol === "anthropic-messages" ? rng.int(0, 50_000) : 0;
        const deltaIn = rng.int(0, 20_000);
        const deltaOut = rng.int(0, 20_000);

        const baseUsage = {
          inputTokens: inTok,
          outputTokens: outTok,
          cacheReadInputTokens: cacheRead,
          cacheCreationInputTokens: cacheWrite,
        };
        const higherUsage = {
          inputTokens: inTok + deltaIn,
          outputTokens: outTok + deltaOut,
          cacheReadInputTokens: cacheRead,
          cacheCreationInputTokens: cacheWrite,
        };

        const c1 = estimateCostUsd(model, baseUsage, protocol);
        const c2 = estimateCostUsd(model, higherUsage, protocol);
        expect(c1).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(c1)).toBe(true);
        expect(c2).toBeGreaterThanOrEqual(c1);

        // Negative / NaN / Infinity inputs must never produce negative or NaN outputs
        const poisoned = {
          inputTokens: rng.pick([-500, Number.NaN, Number.POSITIVE_INFINITY]),
          outputTokens: rng.pick([-100, Number.NaN, Number.NEGATIVE_INFINITY]),
          reasoningTokens: -50,
          cacheReadInputTokens: -20,
          cacheCreationInputTokens: -10,
        };
        expect(estimateCostUsd(model, poisoned, protocol)).toBe(0);
        expect(effectiveOutputTokens(poisoned)).toBe(0);
        expect(effectiveInputTokens(poisoned, protocol)).toBe(0);

        // Anthropic cache pricing ordering: cacheWrite > input > cacheRead for equal token counts
        const n = rng.int(1000, 100_000);
        const costRead = estimateCostUsd(
          "claude-opus-4-6",
          { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: n },
          "anthropic-messages",
        );
        const costInput = estimateCostUsd(
          "claude-opus-4-6",
          { inputTokens: n, outputTokens: 0 },
          "anthropic-messages",
        );
        const costWrite = estimateCostUsd(
          "claude-opus-4-6",
          { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: n },
          "anthropic-messages",
        );
        expect(costWrite).toBeGreaterThan(costInput);
        expect(costInput).toBeGreaterThan(costRead);

        // Gemini reasoning-exclusive output tokens (even when reasoning < output!)
        const gemIn = rng.int(10, 5000);
        const gemOut = rng.int(50, 5000);
        const gemThink = rng.int(1, gemOut - 1);
        expect(
          effectiveOutputTokens({
            inputTokens: gemIn,
            outputTokens: gemOut,
            reasoningTokens: gemThink,
            totalTokens: gemIn + gemOut + gemThink,
          }),
        ).toBe(gemOut + gemThink);

        // Reasoning-inclusive output + cache-exclusive input must NOT double-count reasoningTokens
        const incCacheRead = rng.int(500, 5000);
        const incOut = rng.int(100, 1000);
        const incReason = rng.int(1, incOut - 1);
        expect(
          effectiveOutputTokens({
            inputTokens: 100,
            cacheReadInputTokens: incCacheRead,
            outputTokens: incOut,
            reasoningTokens: incReason,
            totalTokens: 100 + incCacheRead + incOut,
          }),
        ).toBe(incOut);
      },
    );
  });

  test("INV-10: percentile distribution is permutation-invariant & ordered; waterfall timings are monotonic with visible-only decodeTps", () => {
    forAll(
      {
        name: "INV-10 percentile & waterfall invariants",
        seed: 0x2010,
        trials: 200,
      },
      (rng) => {
        const count = rng.int(1, 50);
        const samples = Array.from(
          { length: count },
          () => Math.round(rng.float(0, 5000) * 100) / 100,
        );
        const d1 = computeLatencyDistribution(samples);
        const d2 = computeLatencyDistribution(rng.shuffle(samples));

        expect(d1).toEqual(d2);
        expect(d1.count).toBe(count);
        expect(d1.minMs!).toBeLessThanOrEqual(d1.p50Ms!);
        expect(d1.p50Ms!).toBeLessThanOrEqual(d1.p90Ms!);
        expect(d1.p90Ms!).toBeLessThanOrEqual(d1.p95Ms!);
        expect(d1.p95Ms!).toBeLessThanOrEqual(d1.p99Ms!);
        expect(d1.p99Ms!).toBeLessThanOrEqual(d1.maxMs!);
        expect(d1.stddevMs!).toBeGreaterThanOrEqual(0);

        // Waterfall monotonic clamping even under jittered/out-of-order raw timestamps
        const totalMs = rng.float(25, 4000);
        const ttfbMs = rng.float(-50, totalMs * 1.3);
        const ttftMs = rng.float(-50, totalMs * 1.3);
        const reasoningMs = rng.float(5, totalMs);
        const contentMs = rng.float(reasoningMs, totalMs + 50);
        const contentMs2 = rng.float(contentMs, totalMs + 50);
        const outputTokens = rng.int(20, 500);
        const reasoningTokens = rng.int(1, 19);

        const wf = computeLatencyWaterfall({
          protocol: "openai-chat",
          ttfbMs,
          ttftMs,
          totalMs,
          usage: {
            inputTokens: rng.int(10, 1000),
            outputTokens,
            reasoningTokens,
          },
          frames: [
            {
              seq: 0,
              receivedAtMs: reasoningMs,
              deltaMs: reasoningMs,
              data: JSON.stringify({
                choices: [{ delta: { reasoning_content: "think" } }],
              }),
              isComment: false,
              byteLength: 40,
            },
            {
              seq: 1,
              receivedAtMs: contentMs,
              deltaMs: Math.max(0, contentMs - reasoningMs),
              data: JSON.stringify({
                choices: [{ delta: { content: "ans" } }],
              }),
              isComment: false,
              byteLength: 40,
            },
            {
              seq: 2,
              receivedAtMs: contentMs2,
              deltaMs: Math.max(0, contentMs2 - contentMs),
              data: JSON.stringify({
                choices: [{ delta: { content: "wer" } }],
              }),
              isComment: false,
              byteLength: 40,
            },
          ],
          outputTextLength: 6,
        });

        expect(wf.totalMs).toBeGreaterThan(0);
        expect(wf.ttfbMs!).toBeGreaterThanOrEqual(0);
        expect(wf.ttfbMs!).toBeLessThanOrEqual(wf.totalMs);
        expect(wf.ttftMs!).toBeGreaterThanOrEqual(wf.ttfbMs!);
        expect(wf.ttftMs!).toBeLessThanOrEqual(wf.totalMs);
        if (wf.ttfrMs !== undefined) {
          expect(wf.ttfrMs).toBeGreaterThanOrEqual(wf.ttfbMs!);
          expect(wf.ttfrMs).toBeLessThanOrEqual(wf.totalMs);
        }
        if (wf.ttfcMs !== undefined) {
          expect(wf.ttfcMs).toBeGreaterThanOrEqual(wf.ttftMs!);
          expect(wf.ttfcMs).toBeLessThanOrEqual(wf.totalMs);
        }
        expect(wf.decodeDurationMs).toBeGreaterThan(0);
        expect(wf.decodeDurationMs).toBeLessThanOrEqual(wf.totalMs);
        if (wf.thinkingDurationMs !== undefined) {
          expect(wf.thinkingDurationMs).toBeGreaterThanOrEqual(0);
          const visibleDecodeTokens = outputTokens - reasoningTokens;
          const rawDecodeWindow = wf.totalMs - wf.ttfcMs!;
          if (rawDecodeWindow >= 5) {
            expect(wf.decodeTps).toBeDefined();
            expect(wf.decodeTps!).toBeGreaterThan(0);
            expect(wf.decodeTps!).toBeLessThanOrEqual(
              Math.round((visibleDecodeTokens / 0.005) * 100) / 100 + 0.02,
            );
          } else {
            expect(wf.decodeTps).toBeUndefined();
            expect(wf.tpotMs).toBeUndefined();
          }
        }

        // BUG-1: Non-streaming & 1-frame buffered streams must NEVER fabricate exploding decodeTps
        const nonStreamWf = computeLatencyWaterfall({
          protocol: "openai-chat",
          ttfbMs: totalMs,
          ttftMs: totalMs,
          totalMs,
          usage: { inputTokens: 20, outputTokens },
          outputTextLength: outputTokens * 4,
        });
        expect(nonStreamWf.decodeTps).toBeUndefined();
        expect(nonStreamWf.tpotMs).toBeUndefined();
        expect(nonStreamWf.e2eTps).toBeDefined();
        expect(nonStreamWf.e2eTps!).toBeGreaterThan(0);

        const singleFrameWf = computeLatencyWaterfall({
          protocol: "openai-chat",
          ttfbMs: totalMs - 10,
          ttftMs: totalMs - 10,
          totalMs,
          usage: { inputTokens: 20, outputTokens },
          frames: [
            {
              seq: 0,
              receivedAtMs: totalMs - 10,
              deltaMs: 10,
              data: JSON.stringify({
                choices: [{ delta: { content: "all at once" } }],
              }),
              isComment: false,
              byteLength: 40,
            },
          ],
          outputTextLength: 11,
        });
        expect(singleFrameWf.decodeTps).toBeUndefined();
        expect(singleFrameWf.tpotMs).toBeUndefined();

        // Multi-frame reasoning + single-frame visible tail must not fabricate decodeTps
        const oneVisibleTailWf = computeLatencyWaterfall({
          protocol: "openai-chat",
          ttfbMs: 10,
          ttftMs: 20,
          totalMs: 200,
          usage: { inputTokens: 10, outputTokens: 80, reasoningTokens: 70 },
          frames: [
            {
              seq: 0,
              receivedAtMs: 20,
              deltaMs: 20,
              data: JSON.stringify({
                choices: [{ delta: { reasoning_content: "step 1" } }],
              }),
              isComment: false,
              byteLength: 40,
            },
            {
              seq: 1,
              receivedAtMs: 100,
              deltaMs: 80,
              data: JSON.stringify({
                choices: [{ delta: { reasoning_content: "step 2" } }],
              }),
              isComment: false,
              byteLength: 40,
            },
            {
              seq: 2,
              receivedAtMs: 199,
              deltaMs: 99,
              data: JSON.stringify({
                choices: [{ delta: { content: "final" } }],
              }),
              isComment: false,
              byteLength: 40,
            },
          ],
          outputTextLength: 5,
        });
        expect(oneVisibleTailWf.decodeTps).toBeUndefined();
        expect(oneVisibleTailWf.tpotMs).toBeUndefined();

        // Reasoning-only stream must NOT fabricate ttfcMs
        const reasoningOnly = computeLatencyWaterfall({
          protocol: "openai-chat",
          ttfbMs: 20,
          ttftMs: 50,
          totalMs: 200,
          usage: { inputTokens: 10, outputTokens: 30, reasoningTokens: 30 },
          frames: [
            {
              seq: 0,
              receivedAtMs: 50,
              deltaMs: 50,
              data: JSON.stringify({
                choices: [{ delta: { reasoning_content: "only thinking" } }],
              }),
              isComment: false,
              byteLength: 40,
            },
          ],
          outputTextLength: 0,
        });
        expect(reasoningOnly.ttfrMs).toBe(50);
        expect(reasoningOnly.ttfcMs).toBeUndefined();
        expect(reasoningOnly.decodeTps).toBeUndefined();
      },
    );
  });

  test("INV-11: audio CER/WER satisfy non-negativity, self-identity 0, and empty-reference non-empty-hypothesis -> 1", () => {
    forAll(
      { name: "INV-11 audio CER/WER axioms", seed: 0x2011, trials: 200 },
      (rng) => {
        const makeSentence = () =>
          Array.from({ length: rng.int(1, 6) }, () =>
            rng.string(ALPHA_LOWER, 1, 8),
          ).join(" ");
        const ref = makeSentence();
        const hyp = makeSentence();

        const self = computeAudioErrorRates(ref, ref);
        expect(self.cer).toBe(0);
        expect(self.wer).toBe(0);

        const diff = computeAudioErrorRates(ref, hyp);
        expect(diff.cer).toBeGreaterThanOrEqual(0);
        expect(diff.wer).toBeGreaterThanOrEqual(0);

        const emptyVsNonEmpty = computeAudioErrorRates("", hyp);
        expect(emptyVsNonEmpty.cer).toBe(1);
        expect(emptyVsNonEmpty.wer).toBe(1);

        const emptyVsEmpty = computeAudioErrorRates("", "");
        expect(emptyVsEmpty.cer).toBe(0);
        expect(emptyVsEmpty.wer).toBe(0);
      },
    );
  });

  test("INV-16: diagnostics produce zero false positives on healthy HTTP 200 responses and reject whitespace Retry-After", () => {
    const adversarialPhrases = [
      "The error code insufficient_quota means your account is empty.",
      "When rate limit triggers, servers return 429 and Retry-After.",
      "Upstream returned 502 bad gateway or 401 invalid_api_key in docs.",
      "<html>example tutorial</html> signature mismatch explanation",
    ];
    const protocols = [
      "openai-chat",
      "openai-responses",
      "anthropic-messages",
      "gemini-generate",
    ] as const;

    forAll(
      { name: "INV-16 diagnostics soundness", seed: 0x2016, trials: 200 },
      (rng) => {
        const text = `${rng.pick(adversarialPhrases)} ${rng.string(ALPHA_NUM, 4, 20)}`;
        const response: NormalizedResponse = {
          protocol: rng.pick(protocols),
          statusCode: 200,
          ok: true,
          text,
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          rawBodyText: JSON.stringify({
            choices: [{ message: { content: text } }],
          }),
          headers: {
            "retry-after": rng.pick(["", "   ", "\t", "invalid-header"]),
          },
          totalMs: 120,
          aborted: false,
        };
        expect(
          diagnoseResponseIssue({ protocol: response.protocol, response }),
        ).toBeUndefined();

        const rl = parseRateLimitHeaders({
          "retry-after": rng.pick(["", "   ", "not-a-date"]),
          "x-ratelimit-remaining-requests": "   ",
        });
        expect(rl).toBeUndefined();
      },
    );

    // Unhandled 4xx (JSON 403, 413) must NEVER be misclassified as HTTP_200_FAKE_ALIVE or dropped as undefined
    const d403 = diagnoseResponseIssue({
      protocol: "openai-chat",
      response: {
        protocol: "openai-chat",
        statusCode: 403,
        ok: false,
        text: "",
        toolCalls: [],
        usage: {},
        errorBody: { message: "Forbidden: region not allowed" },
        rawBodyText: '{"message":"Forbidden: region not allowed"}',
        headers: {},
        totalMs: 25,
        aborted: false,
      },
    });
    expect(d403).toBeDefined();
    expect(d403?.category).not.toBe("HTTP_200_FAKE_ALIVE");

    const d413 = diagnoseResponseIssue({
      protocol: "openai-chat",
      response: {
        protocol: "openai-chat",
        statusCode: 413,
        ok: false,
        text: "",
        toolCalls: [],
        usage: {},
        rawBodyText: "Payload Too Large",
        headers: {},
        totalMs: 25,
        aborted: false,
      },
    });
    expect(d413).toBeDefined();
    expect(d413?.category).toBe("PARAM_INCOMPATIBLE");

    // BUG-2a: Reasoning-exhausted HTTP 200 (thinkingText or reasoningTokens > 0 with empty visible text)
    // must be classified as PARAM_INCOMPATIBLE (client_config), NEVER HTTP_200_FAKE_ALIVE.
    forAll(
      {
        name: "BUG-2a reasoning-exhausted vs fake-alive classification",
        seed: 0x202a,
        trials: 100,
      },
      (rng) => {
        const protocol = rng.pick(protocols);
        const hasThinkingText = rng.bool(0.5);
        const reasoningTokens = hasThinkingText
          ? rng.int(0, 500)
          : rng.int(1, 500);
        const exhausted = diagnoseResponseIssue({
          protocol,
          response: {
            protocol,
            statusCode: 200,
            ok: true,
            text: "",
            thinkingText: hasThinkingText
              ? "Step-by-step reasoning..."
              : undefined,
            toolCalls: [],
            finishReason: "length",
            rawFinishReason: "length",
            usage: {
              inputTokens: 20,
              outputTokens: Math.max(16, reasoningTokens),
              reasoningTokens,
            },
            rawBodyText: "{}",
            headers: {},
            totalMs: 120,
            aborted: false,
          },
        });
        expect(exhausted?.category).toBe("PARAM_INCOMPATIBLE");
        expect(exhausted?.owner).toBe("client_config");

        // Truly empty HTTP 200 without reasoning or tool calls MUST still be HTTP_200_FAKE_ALIVE
        const fakeAlive = diagnoseResponseIssue({
          protocol,
          response: {
            protocol,
            statusCode: 200,
            ok: true,
            text: "",
            toolCalls: [],
            finishReason: "stop",
            usage: { inputTokens: 20, outputTokens: 0 },
            rawBodyText: "{}",
            headers: {},
            totalMs: 40,
            aborted: false,
          },
        });
        expect(fakeAlive?.category).toBe("HTTP_200_FAKE_ALIVE");
        expect(fakeAlive?.owner).toBe("relay_gateway");
      },
    );
  });

  test("BUG-2b: Anthropic extracts output_tokens_details.thinking_tokens (JSON & SSE)", () => {
    forAll(
      {
        name: "BUG-2b Anthropic reasoning token extraction",
        seed: 0x202b,
        trials: 100,
      },
      (rng) => {
        const inTok = rng.int(10, 500);
        const thinkTok = rng.int(1, 400);
        const visTok = rng.int(1, 200);
        const outTok = thinkTok + visTok;
        const fieldName = rng.pick(["thinking_tokens", "reasoning_tokens"]);

        const jsonRes = parseAnthropicMessagesJson(
          200,
          JSON.stringify({
            id: "msg_1",
            model: "deepseek-flash",
            content: [
              { type: "thinking", thinking: "pondering" },
              { type: "text", text: "answer" },
            ],
            stop_reason: "end_turn",
            usage: {
              input_tokens: inTok,
              output_tokens: outTok,
              output_tokens_details: { [fieldName]: thinkTok },
            },
          }),
          {},
          { totalMs: 50 },
        );
        expect(jsonRes.usage.reasoningTokens).toBe(thinkTok);
        expect(jsonRes.usage.outputTokens).toBe(outTok);

        const sseRes = parseAnthropicMessagesSse({
          statusCode: 200,
          frames: [
            {
              event: "message_start",
              data: JSON.stringify({
                type: "message_start",
                message: {
                  id: "msg_2",
                  model: "deepseek-flash",
                  usage: { input_tokens: inTok },
                },
              }),
              isComment: false,
            },
            {
              event: "content_block_start",
              data: JSON.stringify({
                type: "content_block_start",
                index: 0,
                content_block: { type: "thinking", thinking: "" },
              }),
              isComment: false,
            },
            {
              event: "content_block_delta",
              data: JSON.stringify({
                type: "content_block_delta",
                index: 0,
                delta: { type: "thinking_delta", thinking: "pondering" },
              }),
              isComment: false,
            },
            {
              event: "content_block_stop",
              data: JSON.stringify({ type: "content_block_stop", index: 0 }),
              isComment: false,
            },
            {
              event: "message_delta",
              data: JSON.stringify({
                type: "message_delta",
                delta: { stop_reason: "end_turn" },
                usage: {
                  output_tokens: outTok,
                  output_tokens_details: { [fieldName]: thinkTok },
                },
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
          totalMs: 80,
        });
        expect(sseRes.usage.reasoningTokens).toBe(thinkTok);
        expect(sseRes.usage.outputTokens).toBe(outTok);
      },
    );
  });

  for (const stream of [false, true]) {
    test.each([
      [200, "Upstream error wrapped in 200"],
      [300, "Multiple choices"],
      [401, "Invalid API key"],
      [502, "Bad gateway"],
    ] as const)(
      `BUG-3c: ${stream ? "SSE" : "JSON"} errors at HTTP %i record transport time only`,
      async (status, message) => {
        const error = { error: { message } };
        const srv = Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch() {
            return stream
              ? new Response(`data: ${JSON.stringify(error)}\n\n`, {
                  status,
                  headers: { "content-type": "text/event-stream" },
                })
              : Response.json(error, { status });
          },
        });
        try {
          for (const protocol of ALL_PROTOCOLS) {
            const resp = await executeRawProtocolRequest(
              `${srv.url.origin}/v1`,
              "sk-invalid",
              {
                protocol,
                model: "deepseek-flash",
                messages: [{ role: "user", content: "hi" }],
                stream,
              },
            );
            expect(resp.statusCode).toBe(status);
            expect(resp.ok).toBe(false);
            expect(resp.ttftMs).toBeUndefined();
            expect(resp.waterfall).toBeUndefined();
            expect(resp.ttfbMs).toBeGreaterThanOrEqual(0);
            expect(resp.totalMs).toBeGreaterThanOrEqual(0);
          }
        } finally {
          await srv.stop(true);
        }
      },
    );
  }

  test("INV-18: cosineSimilarity is bounded in [-1, 1], symmetric, self-1, and NaN-safe; l2Norm >= 0", () => {
    forAll(
      {
        name: "INV-18 embedding vector metric axioms",
        seed: 0x2018,
        trials: 300,
      },
      (rng) => {
        const dim = rng.int(1, 32);
        const a = Array.from({ length: dim }, () => rng.float(-10, 10));
        const b = Array.from({ length: dim }, () => rng.float(-10, 10));

        const simAB = cosineSimilarity(a, b);
        const simBA = cosineSimilarity(b, a);
        expect(simAB).toBeGreaterThanOrEqual(-1);
        expect(simAB).toBeLessThanOrEqual(1);
        expect(simAB).toBe(simBA);

        const normA = l2Norm(a);
        expect(normA).toBeGreaterThanOrEqual(0);
        if (normA > 1e-6) {
          expect(cosineSimilarity(a, a)).toBe(1);
          expect(
            cosineSimilarity(
              a,
              a.map((x) => -x),
            ),
          ).toBe(-1);
        }

        // Poisoned vectors with NaN / Infinity return 0 safely
        const poisoned = [...a];
        poisoned[rng.int(0, dim - 1)] = rng.pick([
          Number.NaN,
          Number.POSITIVE_INFINITY,
        ]);
        expect(cosineSimilarity(poisoned, b)).toBe(0);
        expect(l2Norm(poisoned)).toBe(0);
      },
    );

    // Overflow/underflow scale invariance & no negative zero
    expect(cosineSimilarity([1e200], [1e200])).toBe(1);
    expect(cosineSimilarity([1e-200], [1e-200])).toBe(1);
    expect(Object.is(cosineSimilarity([1, 0], [-1e-6, 1]), -0)).toBe(false);
  });
});

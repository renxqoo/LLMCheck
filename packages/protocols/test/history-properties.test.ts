import { expect, test } from "bun:test";
import {
  ALL_PROTOCOLS,
  WireExchangeSchema,
  type WireSseFrame,
} from "@llmcheck/spec";
import { ALPHA_NUM, forAll } from "@llmcheck/spec/testing";
import {
  computeLatencyWaterfall,
  diagnoseResponseIssue,
  getProtocolAdapter,
  type NormalizedRequest,
} from "../src/index.ts";

function frame(
  payload: object,
  at: number,
  seq = 0,
  previous = 0,
): WireSseFrame {
  const data = JSON.stringify(payload);
  return {
    seq,
    receivedAtMs: at,
    deltaMs: at - previous,
    data,
    isComment: false,
    byteLength: Buffer.byteLength(data),
  };
}

// 511cc53: both adapters can mix visible text and reasoning in one event.
for (const protocol of ["openai-chat", "gemini-generate"] as const) {
  test(`${protocol} buffered streaming threshold uses only visible characters`, () => {
    forAll(
      { name: protocol + " visible threshold", seed: 0x511cc53, trials: 32 },
      (rng) => {
        // Multiples of 20 keep the exact 85% boundary on whole milliseconds.
        const scale = rng.int(3, 2_000);
        const answer = rng.string(ALPHA_NUM, 120, 120);
        const thought = rng.string(ALPHA_NUM, 120, 512);
        const cut = rng.int(1, 118);
        const split = [answer.slice(0, cut), answer.slice(cut)];
        function detected(
          chunks: string[],
          at = 17 * scale,
          totalMs = 20 * scale,
        ) {
          // All chunks arrive in the same flush.
          const frames = chunks.map((text, i) => {
            const delta = { reasoning_content: thought, content: text };
            const parts = [{ thought: true, text: thought }, { text }];
            const payload =
              protocol === "openai-chat"
                ? { choices: [{ delta }] }
                : { candidates: [{ content: { parts } }] };
            return frame(payload, at, i, i ? at : 0);
          });
          return computeLatencyWaterfall({
            protocol,
            totalMs,
            frames,
            usage: {},
            outputTextLength:
              thought.length * chunks.length + chunks.join("").length,
          }).fakeStreamingDetected;
        }
        expect(detected([answer.slice(0, -1)])).toBe(false);
        expect(detected([answer])).toBe(true);
        expect(detected(split)).toBe(true);
        expect(detected(["", ...split])).toBe(false);
        expect(detected(split, 17 * scale - 1)).toBe(false);
        expect(detected(split, 49, 49)).toBe(false);
        expect(detected(split, 50, 50)).toBe(true);
      },
    );
  });
}

// 5cb1e22: a compact trace can retain only the reasoning prefix. Its final
// frame timestamp must yield the same timeout attribution as a complete trace.
test("SSE timeout attribution survives truncation on both sides of 15s silence", () => {
  forAll(
    { name: "SSE timeout attribution", seed: 0x5cb1e22, trials: 32 },
    (rng) => {
      const protocol = "openai-chat";
      const totalMs = rng.int(30_000, 180_000);
      const firstAt = rng.int(1, 5_000);
      const first = frame(
        { choices: [{ delta: { reasoning_content: "thinking" } }] },
        firstAt,
      );
      const thinking = rng.bool();
      const delta = thinking
        ? { reasoning_content: "more" }
        : { content: "answer" };
      const networkError = rng.pick(["Request timeout", "Request timed out"]);
      for (const [gap, abortedByClient, category, owner] of [
        [14_999, true, "CLIENT_BUDGET_OR_ABORT", "client_config"],
        [15_000, true, "GATEWAY_IDLE_TIMEOUT", "relay_gateway"],
        [rng.int(0, 14_999), false, "GATEWAY_IDLE_TIMEOUT", "relay_gateway"],
      ] as const) {
        const lastAt = totalMs - gap;
        const last = frame({ choices: [{ delta }] }, lastAt, 1, firstAt);
        for (const compact of [false, true]) {
          const wire = WireExchangeSchema.parse({
            id: "w",
            runId: "r",
            caseId: "c",
            protocol,
            traceMode: compact ? "compact" : "full",
            method: "POST",
            urlRedacted: "https://relay.example/v1/chat/completions",
            requestHeaders: {},
            requestBodyPreview: "",
            requestByteLength: 0,
            createdAt: "2026-12-30T00:00:00Z",
            statusCode: 200,
            timings: {
              startedAtMs: 0,
              completedAtMs: totalMs,
              totalMs,
              chunkCount: 2,
              lastFrameAtMs: compact ? lastAt : undefined,
            },
            sseStats: {
              isEventStream: true,
              frameCount: 2,
              commentCount: 0,
              hasDoneSentinel: false,
              utf8ReplacementCount: 0,
              invalidJsonFrames: 0,
              abortedByClient,
              abortedMidStream: true,
            },
            sseFrames: compact ? [first] : [first, last],
          });
          expect(
            diagnoseResponseIssue({ protocol, networkError, wire }),
          ).toMatchObject({
            stage: "stream_mid_body",
            category,
            owner,
            evidence: {
              tailSilenceMs: gap,
              lastFrameAtMs: lastAt,
              reasoningOnly: !compact && thinking,
            },
          });
        }
      }
    },
  );
});

test("an explicit promptCacheKey changes only the two OpenAI request bodies", () => {
  forAll({ name: "explicit cache key", seed: 0x5cb1e23, trials: 32 }, (rng) => {
    const key = rng.string(ALPHA_NUM + ":_-.", 1, 64);
    for (const protocol of ALL_PROTOCOLS) {
      const request: NormalizedRequest = {
        protocol,
        model: "fixture",
        system: "Keep the prefix stable",
        messages: [{ role: "user", content: rng.string(ALPHA_NUM, 1, 32) }],
        promptCache: rng.bool(),
        stream: rng.bool(),
      };
      const build = (req: NormalizedRequest) =>
        getProtocolAdapter(protocol).buildRequest(
          "https://relay.example",
          "fixture",
          req,
        );
      const plain = build(request);
      expect(plain.body).not.toHaveProperty("prompt_cache_key");
      const keyed = build({ ...request, promptCacheKey: key });
      if (protocol === "openai-chat" || protocol === "openai-responses") {
        expect(keyed).toEqual({
          ...plain,
          body: { ...plain.body, prompt_cache_key: key },
        });
      } else {
        expect(keyed).toEqual(plain);
      }
    }
  });
});

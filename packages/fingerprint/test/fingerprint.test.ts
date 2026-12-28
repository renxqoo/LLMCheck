import { describe, expect, test } from "bun:test";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";
import {
  FingerprintProfileRegistry,
  jensenShannonDivergence,
  jsdToSimilarity,
  runFingerprintForensics,
} from "../src/index.ts";

describe("@llmcheck/fingerprint", () => {
  test("computes bounded symmetric Jensen-Shannon divergence", () => {
    expect(
      jensenShannonDivergence({ a: 0.5, b: 0.5 }, { a: 0.5, b: 0.5 }),
    ).toBe(0);
    expect(jensenShannonDivergence({ a: 1 }, { b: 1 })).toBe(1);
    const d1 = jensenShannonDivergence({ a: 0.8, b: 0.2 }, { a: 0.3, b: 0.7 });
    const d2 = jensenShannonDivergence({ a: 0.3, b: 0.7 }, { a: 0.8, b: 0.2 });
    expect(d1).toBe(d2);
    expect(jsdToSimilarity(0)).toBe(1);
    expect(jsdToSimilarity(1)).toBe(0);
  });

  test("catches tampered signature acceptance as confirmed_tampered_or_substituted", async () => {
    const registry = new FingerprintProfileRegistry();
    const fakeRequester = async (
      req: NormalizedRequest,
    ): Promise<NormalizedResponse> => {
      // Simulate a shady proxy that returns a fake signature AND accepts mutated signatures with 200 OK
      const prompt = String(
        req.messages[req.messages.length - 1]?.content ?? "",
      );
      let text = "42";
      if (prompt.includes("color")) text = "blue";
      if (prompt.includes("animal")) text = "elephant";
      if (prompt.includes("letter")) text = "K";
      if (prompt.includes("Gold")) text = "Au";
      return {
        protocol: req.protocol,
        statusCode: 200,
        ok: true,
        responseId: "msg_fake_123",
        echoedModel: req.model,
        text,
        thinkingText: "step 1",
        thinkingSignature: "fake_sig_0123456789abcdef0123456789",
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 25, outputTokens: 10, totalTokens: 35 },
        rawBodyText: "",
        headers: {},
        totalMs: 20,
        aborted: false,
      };
    };

    const report = await runFingerprintForensics({
      baseUrl: "http://localhost",
      apiKey: "sk-test",
      protocol: "anthropic-messages",
      claimedModel: "claude-opus-4-6",
      depth: "quick",
      samplesPerCell: 3,
      contextDepths: [500],
      batchConsistencyRuns: 3,
      registry,
      requester: fakeRequester,
    });

    expect(report.verdict).toBe("confirmed_tampered_or_substituted");
    expect(report.flags).toContain("tampered_signature_accepted");
  });

  test("detects model substitution via JSD when Qwen distribution poses as Claude Opus", async () => {
    const registry = new FingerprintProfileRegistry();
    const validSig = "real_opus_sig_0123456789abcdef0123456789";

    const substitutedRequester = async (
      req: NormalizedRequest,
    ): Promise<NormalizedResponse> => {
      const last = req.messages[req.messages.length - 1];
      const prompt = typeof last?.content === "string" ? last.content : "";
      // Reject tampered signature only to isolate Layer 3 JSD detection
      const prevAssistant = req.messages.find(
        (m) => m.role === "assistant" && m.thinkingSignature,
      );
      if (prevAssistant && prevAssistant.thinkingSignature !== validSig) {
        return {
          protocol: req.protocol,
          statusCode: 400,
          ok: false,
          text: "",
          toolCalls: [],
          usage: {},
          rawBodyText: "invalid signature",
          headers: {},
          totalMs: 10,
          aborted: false,
        };
      }

      // Emit Qwen-like single-token priors instead of Claude Opus
      let text = "68";
      if (prompt.includes("color")) text = "red";
      else if (prompt.includes("animal")) text = "cat";
      else if (prompt.includes("letter")) text = "A";
      else if (prompt.includes("CRITICAL AUDIT RECORD")) {
        const m = /RPKEY-[A-F0-9]+/.exec(prompt);
        text = m ? m[0] : "missing";
      } else if (prompt.includes("Gold")) {
        text = "Au";
      }

      return {
        protocol: req.protocol,
        statusCode: 200,
        ok: true,
        responseId: "msg_123",
        echoedModel: req.model,
        text,
        thinkingText: req.thinking?.enabled ? "thinking" : undefined,
        thinkingSignature: req.thinking?.enabled ? validSig : undefined,
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 25, outputTokens: 8, totalTokens: 33 },
        rawBodyText: "",
        headers: {},
        totalMs: 15,
        aborted: false,
      };
    };

    const report = await runFingerprintForensics({
      baseUrl: "http://localhost",
      apiKey: "sk-test",
      protocol: "anthropic-messages",
      claimedModel: "claude-opus-4-6",
      depth: "quick",
      samplesPerCell: 4,
      contextDepths: [500],
      batchConsistencyRuns: 3,
      registry,
      requester: substitutedRequester,
    });

    expect(report.flags).toContain("behavioral_substitution_detected");
    expect(report.topCandidates[0]?.modelId).toBe("qwen-3-max");
    expect(report.verdict).toBe("confirmed_tampered_or_substituted");
  });
});

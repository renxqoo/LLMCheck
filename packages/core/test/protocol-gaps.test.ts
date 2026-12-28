import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunPlanInputSchema } from "@llmcheck/spec";
import { RelayAuditEngine } from "../src/index.ts";
import { FaultyRelayMockServer } from "../src/testing/faulty-relay-mock.ts";

describe("@llmcheck/core protocol & API gap coverage", () => {
  let mock: FaultyRelayMockServer;
  let mockBaseUrl: string;
  let tempDir: string;
  let engine: RelayAuditEngine;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "rp-proto-gaps-"));
    mock = new FaultyRelayMockServer("healthy");
    const started = await mock.start();
    mockBaseUrl = started.baseUrl;
    engine = new RelayAuditEngine({
      storeOptions: { dataDir: tempDir, dbPath: join(tempDir, "test.db") },
    });
  });

  afterAll(async () => {
    await engine.dispose();
    mock.stop();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("audits LC-PROTO-006/007/008, LC-AUX-001, LC-NEG-003, all 10 multimodal modalities, and OpenAI+Gemini embeddings", async () => {
    mock.setMode("healthy");
    const handle = await engine.startRun(
      RunPlanInputSchema.parse({
        baseUrl: mockBaseUrl,
        apiKey: "sk-gap-coverage-secret-1234",
        models: ["claude-opus-4-6"],
        protocols: [
          "openai-chat",
          "openai-responses",
          "anthropic-messages",
          "gemini-generate",
        ],
        drivers: ["raw", "openai-sdk", "anthropic-sdk", "gemini-sdk"],
        preset: "full",
        suites: ["protocol", "negative", "multimodal", "embeddings"],
        protocolOptions: {
          testBuiltInTools: true,
          testStatefulResponses: true,
          testAuxiliaryEndpoints: true,
        },
        multimodal: {
          modalities: [
            "image-vision",
            "multi-image-vision",
            "document-pdf",
            "audio-input",
            "image-gen",
            "image-edit",
            "audio-tts",
            "audio-stt",
            "video-gen",
            "audio-realtime",
          ],
          pollIntervalMs: 15,
          pollTimeoutMs: 5000,
        },
        concurrency: 4,
        budget: { maxUsd: 5.0, maxTokens: 500_000, timeoutMs: 120_000 },
      }),
    );
    const summary = await handle.done;
    const detail = engine.getRun(summary.id)!;

    expect(
      detail.cases
        .filter((c) => c.status === "failed" || c.status === "error")
        .map((c) => [c.caseId, c.assertions.filter((a) => !a.passed)]),
    ).toEqual([]);
    expect(summary.caseFailed).toBe(0);

    // Verify all newly added rule IDs executed and passed
    const rules = new Set(detail.cases.map((c) => c.ruleId));
    expect(rules.has("LC-PROTO-006")).toBe(true);
    expect(rules.has("LC-PROTO-007")).toBe(true);
    expect(rules.has("LC-PROTO-008")).toBe(true);
    expect(rules.has("LC-AUX-001")).toBe(true);
    expect(rules.has("LC-NEG-003")).toBe(true);

    // Verify deep SDK cases ran for all 3 official Core SDKs across all 4 protocols
    const sdkDeepIds = detail.cases
      .filter((c) => c.caseId.endsWith(".sdk_deep"))
      .map((c) => c.caseId)
      .sort();
    expect(sdkDeepIds).toEqual([
      "protocol.anthropic-messages.anthropic-sdk.sdk_deep",
      "protocol.gemini-generate.gemini-sdk.sdk_deep",
      "protocol.openai-chat.openai-sdk.sdk_deep",
      "protocol.openai-responses.openai-sdk.sdk_deep",
    ]);

    // Verify OpenAI + Gemini embeddings both passed
    const embIds = detail.cases
      .filter((c) => c.suiteId === "embeddings")
      .map((c) => c.caseId)
      .sort();
    expect(embIds).toEqual([
      "embeddings.gemini-generate.vector_integrity",
      "embeddings.vector_integrity",
    ]);

    // Verify Gemini Veo + Gemini Live WS + new multimodal input cases ran
    const mmIds = new Set(
      detail.cases
        .filter((c) => c.suiteId === "multimodal")
        .map((c) => c.caseId),
    );
    expect(mmIds.has("multimodal.openai-chat.multi_image_vision")).toBe(true);
    expect(mmIds.has("multimodal.openai-chat.document_pdf")).toBe(true);
    expect(mmIds.has("multimodal.openai-chat.audio_input")).toBe(true);
    expect(mmIds.has("multimodal.image_edit")).toBe(true);
    expect(mmIds.has("multimodal.gemini-generate.video_gen")).toBe(true);
    expect(mmIds.has("multimodal.gemini-generate.audio_realtime_ws")).toBe(
      true,
    );

    // Verify Responses stateful continuity actually recalled STATE_7492
    const respParams = detail.cases.find(
      (c) => c.caseId === "protocol.openai-responses.params_and_tool_controls",
    )!;
    expect(
      respParams.assertions.find(
        (a) => a.id === "responses_stateful_previous_id",
      )?.passed,
    ).toBe(true);
    expect(
      respParams.assertions.find((a) => a.id === "native_count_tokens")?.passed,
    ).toBe(true);

    // Verify Anthropic audio-input skips cleanly when anthropic-messages is the multimodal protocol
    const antAudio = await (
      await engine.startRun(
        RunPlanInputSchema.parse({
          baseUrl: mockBaseUrl,
          apiKey: "sk-gap-coverage-secret-1234",
          models: ["claude-opus-4-6"],
          protocols: ["anthropic-messages"],
          suites: ["multimodal"],
          multimodal: { modalities: ["audio-input"] },
        }),
      )
    ).done;
    const antAudioDetail = engine.getRun(antAudio.id)!;
    expect(antAudioDetail.cases[0]?.status).toBe("skipped");
  });

  test("LC-NEG-003 catches 500 on malformed JSON and verifies 429 Retry-After header + retry recovery", async () => {
    let keepaliveCalls = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const raw = await req.text();
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(raw);
        } catch {
          // Intentionally buggy gateway returns 500 on malformed JSON
          return new Response("Internal Server Error", { status: 500 });
        }
        const msgs = Array.isArray(body.messages) ? body.messages : [];
        if (msgs.length === 0) {
          return Response.json(
            { error: { message: "empty" } },
            { status: 400 },
          );
        }
        if (
          typeof body.max_tokens === "number" &&
          body.max_tokens > 1_000_000
        ) {
          return Response.json(
            { error: { message: "too large" } },
            { status: 400 },
          );
        }
        if (raw.includes("Keepalive hygiene probe")) {
          keepaliveCalls += 1;
          if (keepaliveCalls === 1) {
            return Response.json(
              { error: { message: "rate limited" } },
              {
                status: 429,
                headers: {
                  "retry-after": "0.05",
                  "x-ratelimit-remaining-requests": "0",
                },
              },
            );
          }
        }
        return new Response(
          'data: {"choices":[{"delta":{"content":"KEEPALIVE_OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    try {
      const summary = await (
        await engine.startRun(
          RunPlanInputSchema.parse({
            baseUrl: server.url.origin,
            apiKey: "sk-test",
            models: ["gpt-5"],
            protocols: ["openai-chat"],
            suites: ["negative"],
            modelParams: { maxTokens: 512 },
          }),
        )
      ).done;
      const detail = engine.getRun(summary.id)!;
      const boundary = detail.cases.find(
        (c) => c.caseId === "negative.openai-chat.boundary_and_recovery",
      )!;
      expect(boundary.status).toBe("failed");
      expect(
        boundary.assertions.find((a) => a.id === "malformed_json_400")?.passed,
      ).toBe(false);
      // Proxy must NOT clamp negative-suite max_tokens=99_999_999 down to modelParams.maxTokens
      expect(
        boundary.assertions.find(
          (a) => a.id === "oversized_max_tokens_boundary",
        )?.passed,
      ).toBe(true);
      expect(
        boundary.assertions.find(
          (a) => a.id === "keepalive_and_rate_limit_hygiene",
        )?.passed,
      ).toBe(true);
      expect(boundary.metrics.retryRecovered).toBe(true);
      expect(boundary.metrics.rateLimitHeadersPresent).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("LC-PROTO-007 warns cleanly on 400 unsupported built-in tool and fails on 500 crash", async () => {
    for (const status of [400, 500]) {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          return Response.json(
            {
              error: {
                message: status === 400 ? "web_search unsupported" : "boom",
              },
            },
            { status },
          );
        },
      });
      try {
        const summary = await (
          await engine.startRun(
            RunPlanInputSchema.parse({
              baseUrl: server.url.origin,
              apiKey: "sk-test",
              models: ["gpt-5"],
              protocols: ["openai-responses"],
              suites: ["protocol"],
              preset: "standard",
              protocolOptions: { testBuiltInTools: true },
            }),
          )
        ).done;
        const detail = engine.getRun(summary.id)!;
        const bt = detail.cases.find(
          (c) => c.caseId === "protocol.openai-responses.builtin_tools",
        )!;
        expect(bt.status).toBe(status === 400 ? "warning" : "failed");
      } finally {
        server.stop(true);
      }
    }
  });

  test("Azure OpenAI saved target persists queryParams & api-key authScheme and forwards cleanly through WireAuditProxy", async () => {
    let seenUrl = "";
    let seenApiKey = "";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seenUrl = req.url;
        seenApiKey = req.headers.get("api-key") ?? "";
        return Response.json({
          id: "chatcmpl-azure-1",
          model: "gpt-4o",
          choices: [
            {
              message: { role: "assistant", content: "PONG" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
        });
      },
    });
    try {
      const secret = "azure-super-secret-key-987654";
      const saved = engine.upsertTarget({
        name: "azure-openai-prod",
        baseUrl: `${server.url.origin}/openai/deployments/gpt-4o`,
        apiKeyRef: secret,
        protocols: ["openai-chat"],
        authOverrides: { "openai-chat": "api-key" },
        queryParams: {
          "api-version": "2024-10-21",
          apiVersion: "2024-10-21",
          sig: "sas-secret-token-777777",
        },
      });
      expect(saved.queryParams["api-version"]).toBe("2024-10-21");
      expect(saved.queryParams.apiVersion).toBe("2024-10-21");
      expect(saved.queryParams.sig).not.toContain("777777");
      const listed = engine
        .listTargets()
        .find((t) => t.name === "azure-openai-prod")!;
      expect(listed.queryParams.sig).not.toContain("777777");
      expect(listed.queryParams.apiVersion).toBe("2024-10-21");

      const summary = await (
        await engine.startRun(
          RunPlanInputSchema.parse({
            targetName: "azure-openai-prod",
            models: ["gpt-4o"],
            protocols: ["openai-chat"],
            drivers: ["raw"],
            preset: "smoke",
            suites: ["protocol"],
          }),
        )
      ).done;
      const detail = engine.getRun(summary.id)!;
      const basic = detail.cases.find(
        (c) => c.caseId === "protocol.openai-chat.basic",
      )!;
      expect(basic.status).toBe("passed");
      expect(seenUrl).toContain("/openai/deployments/gpt-4o/chat/completions");
      expect(seenUrl).toContain("api-version=2024-10-21");
      expect(seenApiKey).toBe(secret);

      const wires = engine.getWireExchanges(summary.id);
      expect(JSON.stringify(wires)).not.toContain(secret);
    } finally {
      server.stop(true);
    }
  });
});

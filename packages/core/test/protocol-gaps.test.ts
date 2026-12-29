import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CalibrationJobManager } from "../src/index.ts";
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

  test("WireAuditProxy exempts thinking & fingerprint probes from modelParams.maxTokens clamping and AI judge escalates maxTokens on reasoning truncation", async () => {
    const observedThinkingMaxTokens: number[] = [];
    const observedSequenceMaxTokens: number[] = [];
    const observedJudgeMaxTokens: number[] = [];

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const raw = await req.text();
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          // ignore non-JSON body
        }
        const maxTok = Number(body.max_tokens ?? 0);
        const isStream = body.stream === true;
        const sysText =
          typeof body.system === "string"
            ? body.system
            : JSON.stringify(body.system ?? "");
        const msgText = JSON.stringify(body.messages ?? "");

        // AI judge call
        if (sysText.includes("impartial LLM evaluation judge")) {
          observedJudgeMaxTokens.push(maxTok);
          if (maxTok < 1024) {
            return Response.json({
              id: "msg_judge_trunc",
              type: "message",
              role: "assistant",
              model: body.model,
              content: [
                {
                  type: "thinking",
                  thinking: "internal reasoning exhausting 512 tokens",
                },
              ],
              stop_reason: "max_tokens",
              usage: {
                input_tokens: 400,
                output_tokens: maxTok,
                output_tokens_details: { thinking_tokens: maxTok },
              },
            });
          }
          return Response.json({
            id: "msg_judge_ok",
            type: "message",
            role: "assistant",
            model: body.model,
            content: [
              { type: "thinking", thinking: "concise review" },
              {
                type: "text",
                text: '{"score": 92, "passed": true, "reason": "Complete and structured"}',
              },
            ],
            stop_reason: "end_turn",
            usage: { input_tokens: 400, output_tokens: 90 },
          });
        }

        // Thinking effort_and_budget probe
        if (msgText.includes("120 km at 60 km/h")) {
          observedThinkingMaxTokens.push(maxTok);
          const thinkingLen = maxTok > 3000 ? 600 : 120;
          return Response.json({
            id: "msg_think_1",
            type: "message",
            role: "assistant",
            model: body.model,
            content: [
              {
                type: "thinking",
                thinking: "step ".repeat(Math.floor(thinkingLen / 5)),
                signature: "sig_valid_1234567890abcdef",
              },
              { type: "text", text: "The exact average speed is 48 km/h." },
            ],
            stop_reason: "end_turn",
            usage: {
              input_tokens: 45,
              output_tokens: maxTok > 3000 ? 280 : 90,
              output_tokens_details: {
                thinking_tokens: maxTok > 3000 ? 240 : 60,
              },
            },
          });
        }

        // Sequence fingerprint probe (triggers reasoning length truncation when max_tokens < 4096)
        if (msgText.includes("Choose 128 integers")) {
          observedSequenceMaxTokens.push(maxTok);
          if (maxTok < 4096) {
            const sse =
              `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_seq_trunc", model: body.model, usage: { input_tokens: 60, output_tokens: 0 } } })}\n\n` +
              `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n` +
              `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"reasoning consumed all tokens"}}\n\n` +
              `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: maxTok } })}\n\n` +
              `event: message_stop\ndata: {"type":"message_stop"}\n\n`;
            return new Response(sse, {
              headers: { "content-type": "text/event-stream" },
            });
          }
          const nums = Array.from(
            { length: 128 },
            (_, i) => ((i * 23 + 11) % 355) + 1,
          ).join(", ");
          const sse =
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_seq_ok", model: body.model, usage: { input_tokens: 60, output_tokens: 0 } } })}\n\n` +
            `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n` +
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: nums } })}\n\n` +
            `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":360}}\n\n` +
            `event: message_stop\ndata: {"type":"message_stop"}\n\n`;
          return new Response(sse, {
            headers: { "content-type": "text/event-stream" },
          });
        }

        if (isStream) {
          const sse =
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_sc", model: body.model, usage: { input_tokens: 30, output_tokens: 0 } } })}\n\n` +
            `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n` +
            `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK 42"}}\n\n` +
            `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":8}}\n\n` +
            `event: message_stop\ndata: {"type":"message_stop"}\n\n`;
          return new Response(sse, {
            headers: { "content-type": "text/event-stream" },
          });
        }

        return Response.json({
          id: "msg_default",
          type: "message",
          role: "assistant",
          model: body.model,
          content: [{ type: "text", text: "OK 42" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 30, output_tokens: 8 },
        });
      },
    });

    try {
      const summary = await (
        await engine.startRun(
          RunPlanInputSchema.parse({
            baseUrl: server.url.origin,
            apiKey: "sk-test",
            models: ["claude-opus-4-6"],
            protocols: ["anthropic-messages"],
            drivers: ["raw"],
            suites: ["thinking", "fingerprint", "scenario"],
            flakeRetries: 1,
            modelParams: { maxTokens: 1024 },
            thinking: { enabled: true, budgetTokens: 3072 },
            fingerprint: {
              depth: "standard",
              samplesPerCell: 2,
              enableLogprobs: false,
              enableBehavioral: false,
              enableShortVsLong: false,
              enableQuantizationCheck: false,
              contextDepths: [500],
              batchConsistencyRuns: 2,
            },
            scenarios: {
              cases: [
                {
                  id: "judge-retry-case",
                  useTools: false,
                  streams: [false],
                  prompt: "Give a short diagnosis.",
                  aiReview: {
                    enabled: true,
                    rubric: "Check clarity",
                    passScore: 80,
                    judge: { mode: "self", maxTokens: 512 },
                  },
                },
              ],
            },
          }),
        )
      ).done;

      const detail = engine.getRun(summary.id)!;
      // 1. Thinking highBudget+1024 (4096) was NOT clamped to modelParams.maxTokens (1024)
      expect(observedThinkingMaxTokens).toContain(4096);
      // 2. Fingerprint L3s reasoning-truncation retry (16384) was NOT clamped to 1024,
      //    standard depth always captures all 3 sequence replies, and deterministic tamper
      //    verdicts do NOT trigger redundant flakeRetries (1 attempt, not 2!)
      expect(observedSequenceMaxTokens).toContain(16384);
      expect(observedSequenceMaxTokens.filter((m) => m === 16384).length).toBe(
        3,
      );
      const fpCase = detail.cases.find(
        (c) => c.caseId === "fingerprint.anthropic-messages.five_layer",
      )!;
      expect(fpCase.attempts).toBe(1);
      // 3. AI Judge escalated from 512 -> 2048 on reasoning length truncation and passed cleanly
      expect(observedJudgeMaxTokens[0]).toBe(512);
      expect(observedJudgeMaxTokens).toContain(2048);
      const scCase = detail.cases.find((c) =>
        c.caseId.includes("judge-retry-case"),
      )!;
      expect(scCase.status).toBe("passed");
      expect(
        scCase.assertions.find((a) => a.id === "ai_review_obs")?.passed,
      ).toBe(true);

      // 4. Live execution telemetry emits plannedCases, per-layer fingerprint steps, AI review step, and enriched wire metadata
      const runEvents = engine.getRunEvents(summary.id);
      const startedEv = runEvents.find((e) => e.type === "run.started");
      expect(startedEv?.type).toBe("run.started");
      if (startedEv?.type === "run.started") {
        expect(startedEv.plannedCases?.length).toBeGreaterThanOrEqual(4);
      }
      const fpSteps = runEvents.filter(
        (e) =>
          e.type === "step.completed" &&
          e.caseId === "fingerprint.anthropic-messages.five_layer",
      );
      expect(fpSteps.length).toBe(8);
      expect(
        fpSteps.some(
          (e) =>
            e.type === "step.completed" &&
            e.summary.includes("[L3s_sequence_fingerprint]"),
        ),
      ).toBe(true);
      const aiReviewStep = runEvents.find(
        (e) => e.type === "step.completed" && e.summary.includes("AI review ("),
      );
      expect(aiReviewStep).toBeDefined();
      const richWire = runEvents.find(
        (e) =>
          e.type === "wire.captured" &&
          e.endpoint === "/v1/messages" &&
          typeof e.outputTokens === "number",
      );
      expect(richWire).toBeDefined();
    } finally {
      server.stop(true);
    }
  });

  test("CalibrationJobManager runs detached across subscriber disconnects, replays snapshots on re-attach, and persists history across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llmcheck-cal-jobs-"));
    try {
      const mgr = new CalibrationJobManager(dir);
      let releaseFinish!: () => void;
      const gate = new Promise<void>((r) => {
        releaseFinish = r;
      });

      const job = mgr.startJob(
        {
          modelId: "claude-opus-5.6",
          family: "claude",
          protocol: "anthropic-messages",
          baseUrl: "https://official.example.com/v1?api_key=secret-123",
        },
        async (_signal, onProgress) => {
          onProgress({
            stage: "single_token",
            stageIndex: 1,
            totalStages: 6,
            status: "running",
            completedProbes: 4,
            totalProbes: 20,
            okProbes: 4,
            failedProbes: 0,
            message: "Cell 1/2",
            lastStatusCode: 200,
            lastDurationMs: 120,
          });
          await gate;
          return {
            schemaVersion: 2,
            modelId: "claude-opus-5.6",
            family: "claude",
            aliases: [],
            source: "calibrated-official",
            version: "2.0.0",
            tokenizerDeltaVector: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
            supportsCryptoSignature: true,
            singleTokenCells: { num_1_100_en: { "42": 1 } },
            updatedAt: new Date().toISOString(),
          };
        },
      );

      expect(job.status).toBe("running");
      expect(job.endpointLabel).toBe("https://official.example.com/v1");
      expect(job.endpointLabel).not.toContain("secret-123");

      // Simulate browser tab #1 subscribing, then refreshing (disconnecting) mid-job
      const seen1: string[] = [];
      const unsub1 = mgr.subscribe(job.id, (ev) => seen1.push(ev.type))!;
      expect(seen1[0]).toBe("snapshot");
      unsub1();

      // Job MUST STILL BE RUNNING after tab disconnect!
      expect(mgr.getJob(job.id)?.status).toBe("running");
      expect(mgr.getJob(job.id)?.completedProbes).toBe(4);

      // Simulate refreshed page re-attaching and receiving completion
      const seen2: Array<{ type: string; probes: number }> = [];
      let resolveCompleted!: () => void;
      const done = new Promise<void>((r) => {
        resolveCompleted = r;
      });
      const unsub2 = mgr.subscribe(job.id, (ev) => {
        seen2.push({ type: ev.type, probes: ev.job.completedProbes });
        if (ev.type === "completed") resolveCompleted();
      })!;
      expect(seen2[0]).toEqual({ type: "snapshot", probes: 4 });

      releaseFinish();
      await done;
      unsub2();

      const completed = mgr.getJob(job.id)!;
      expect(completed.status).toBe("completed");
      expect(completed.signals).toEqual(["1TOK", "12D", "SIG"]);

      // Restarting manager from same dataDir reloads persisted history cleanly
      const restarted = new CalibrationJobManager(dir);
      const persisted = restarted.listJobs();
      expect(persisted).toHaveLength(1);
      expect(persisted[0]?.id).toBe(job.id);
      expect(persisted[0]?.status).toBe("completed");
      mgr.dispose();
      restarted.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

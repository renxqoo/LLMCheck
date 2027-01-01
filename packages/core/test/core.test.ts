import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunRequestSchema, TestSetCreateInputSchema } from "@llmcheck/spec";
import {
  RelayAuditEngine,
  SqliteStore,
  createLLMCheckRuntime,
  emptyScorecard,
  formatReportHtml,
  formatReportJunitXml,
  formatReportMarkdown,
} from "../src/index.ts";
import { FaultyRelayMockServer } from "@llmcheck/test-fixtures";

describe("@llmcheck/core full-matrix audit & fault detection", () => {
  let mock: FaultyRelayMockServer;
  let mockBaseUrl: string;
  let tempDir: string;
  let engine: RelayAuditEngine;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "rp-core-test-"));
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

  test("passes full 4-protocol + Core SDKs + thinking + usage + fingerprint + long-task + multimodal + stability on healthy relay", async () => {
    mock.setMode("healthy");
    const secretKey = "sk-real-secret-never-leak-123456";
    const target = engine.upsertTarget({
      name: "healthy-relay",
      baseUrl: mockBaseUrl,
      apiKeyRef: secretKey,
      protocols: [
        "openai-chat",
        "openai-responses",
        "anthropic-messages",
        "gemini-generate",
      ],
    });
    expect(target.apiKeyPreview).not.toContain("never-leak");

    const handle = await engine.startRun({
      targetName: "healthy-relay",
      models: ["claude-opus-4-6"],
      protocols: [
        "openai-chat",
        "openai-responses",
        "anthropic-messages",
        "gemini-generate",
      ],
      crossProtocolMatrix: false,
      drivers: ["raw", "openai-sdk", "anthropic-sdk", "gemini-sdk"],
      preset: "full",
      concurrency: 3,
      budget: { maxUsd: 5.0, maxTokens: 500_000, timeoutMs: 120_000 },
      longTask: {
        steps: 2,
        templates: ["repo-bugfix", "deterministic-chain"],
        contextPressureTokens: 0,
        stepTimeoutMs: 15_000,
      },
      fingerprint: {
        depth: "quick",
        samplesPerCell: 3,
        contextDepths: [600],
        batchConsistencyRuns: 3,
      },
      multimodal: {
        modalities: [
          "image-vision",
          "image-gen",
          "audio-tts",
          "audio-stt",
          "video-gen",
          "audio-realtime",
        ],
        pollIntervalMs: 20,
        pollTimeoutMs: 5000,
      },
      stability: {
        concurrency: 2,
        requestsPerWave: 4,
        waves: 1,
        maxP95TtftMs: 5000,
      },
    });

    const events = [];
    for await (const ev of handle.events) events.push(ev);
    const summary = await handle.done;

    expect(summary.status).toBe("completed");
    expect(summary.scorecard.overall).toBeGreaterThanOrEqual(80);
    expect(summary.caseFailed).toBe(0);
    expect(events.some((e) => e.type === "run.started")).toBe(true);
    expect(events.some((e) => e.type === "run.completed")).toBe(true);

    const detail = engine.getRun(summary.id)!;
    expect(detail.fingerprintReports.length).toBe(4);

    // Verify wire capture redaction: secret key MUST NOT appear anywhere in wires or exports
    const wires = engine.getWireExchanges(summary.id);
    expect(wires.length).toBeGreaterThan(10);
    expect(JSON.stringify(wires)).not.toContain(secretKey);

    const md = formatReportMarkdown(detail);
    const mdZh = formatReportMarkdown(detail, "zh");
    const xml = formatReportJunitXml(detail);
    const html = formatReportHtml(detail, {
      wires,
      events: engine.getRunEvents(summary.id),
      artifacts: engine.listCaseArtifacts(summary.id),
    });
    const htmlZh = formatReportHtml(detail, {
      wires,
      events: engine.getRunEvents(summary.id),
      artifacts: engine.listCaseArtifacts(summary.id),
      locale: "zh",
    });
    expect(md).toContain("Four-Dimension Scorecard");
    expect(mdZh).toContain("LLMCheck 中转站审计与取证报告");
    expect(mdZh).toContain("中转站生产可用标准");
    expect(xml).toContain("<testsuites");
    expect(html).toContain("LLMCheck Forensic Audit");
    expect(html).toContain("@media print");
    expect(html).toContain("size: A4");
    expect(html).not.toContain(secretKey);
    expect(htmlZh).toContain("LLMCheck 审计报告");
    expect(htmlZh).toContain("window.print()");
    expect(htmlZh).toContain("非流式");
    expect(html).toContain("Non-stream");
    expect(htmlZh).not.toContain(secretKey);

    // Non-streaming cases must not backfill case.tps with e2eTps (would dilute decode TPS averages)
    const nonStreamCases = detail.cases.filter(
      (c) =>
        c.waterfall &&
        c.waterfall.frameCount === 0 &&
        c.waterfall.decodeTps === undefined &&
        c.waterfall.e2eTps !== undefined,
    );
    expect(nonStreamCases.length).toBeGreaterThan(0);
    for (const c of nonStreamCases) {
      expect(c.tps).toBeUndefined();
    }

    // Verify all 10 suites ran cleanly including negative, prompt-integrity, embeddings
    expect(detail.cases.some((c) => c.suiteId === "negative")).toBe(true);
    expect(detail.cases.some((c) => c.suiteId === "prompt-integrity")).toBe(
      true,
    );
    expect(detail.cases.some((c) => c.suiteId === "embeddings")).toBe(true);
    expect(detail.rubricId).toBe("relay-production");
    expect(engine.getRunEvents(summary.id).length).toBeGreaterThan(5);
    expect(engine.listCaseArtifacts(summary.id).length).toBeGreaterThanOrEqual(
      2,
    );
  });

  test("protocol probes omit unset temperature and retain explicit zero in both modes", async () => {
    mock.setMode("healthy");
    for (const temperature of [undefined, 0]) {
      const run = await (
        await engine.startRun({
          baseUrl: mockBaseUrl,
          apiKey: "test-only",
          models: ["test-model"],
          protocols: [
            "openai-chat",
            "openai-responses",
            "anthropic-messages",
            "gemini-generate",
          ],
          crossProtocolMatrix: false,
          drivers: ["raw"],
          preset: "smoke",
          suites: ["protocol"],
          concurrency: 2,
          modelParams: { temperature },
          flakeRetries: 0,
        })
      ).done;
      const wires = engine.getWireExchanges(run.id);
      expect(wires).toHaveLength(8);
      for (const wire of wires) {
        const body = JSON.parse(wire.requestBodyPreview);
        const parameters =
          wire.protocol === "gemini-generate" ? body.generationConfig : body;
        expect(parameters.temperature).toBe(temperature);
      }
    }
  });

  test("catches protocol, streaming, thinking, usage, cache, fingerprint, and media faults with exact diagnostic/verdict assertions", async () => {
    const faultChecks: Array<{
      mode: Parameters<FaultyRelayMockServer["setMode"]>[0];
      protocol: "openai-chat" | "anthropic-messages";
      suites: Array<
        "protocol" | "thinking" | "usage" | "fingerprint" | "multimodal"
      >;
      verify: (
        detail: NonNullable<ReturnType<RelayAuditEngine["getRun"]>>,
      ) => void;
    }> = [
      {
        mode: "http_200_empty",
        protocol: "openai-chat",
        suites: ["protocol"],
        verify: (d) =>
          expect(
            d.cases.some((c) =>
              c.diagnostics.some(
                (diag) => diag.category === "HTTP_200_FAKE_ALIVE",
              ),
            ),
          ).toBe(true),
      },
      {
        mode: "missing_done",
        protocol: "openai-chat",
        suites: ["protocol"],
        verify: (d) =>
          expect(
            d.cases.some((c) =>
              c.diagnostics.some(
                (diag) => diag.category === "STREAM_TRUNCATED",
              ),
            ),
          ).toBe(true),
      },
      {
        mode: "utf8_split_corrupt",
        protocol: "openai-chat",
        suites: ["protocol"],
        verify: (d) =>
          expect(
            d.cases.some((c) =>
              c.diagnostics.some(
                (diag) => diag.category === "STREAM_CORRUPTED_ENCODING",
              ),
            ),
          ).toBe(true),
      },
      {
        mode: "broken_tool_json",
        protocol: "openai-chat",
        suites: ["protocol"],
        verify: (d) =>
          expect(
            d.cases.some(
              (c) =>
                c.ruleId === "LC-PROTO-003" &&
                c.assertions.some(
                  (a) => !a.passed && a.id === "tool_json_valid",
                ),
            ),
          ).toBe(true),
      },
      {
        mode: "wrong_finish_reason",
        protocol: "openai-chat",
        suites: ["protocol"],
        verify: (d) =>
          expect(
            d.cases.some(
              (c) =>
                c.ruleId === "LC-PROTO-004" &&
                c.assertions.some(
                  (a) => !a.passed && a.id === "finish_reason_length",
                ),
            ),
          ).toBe(true),
      },
      {
        mode: "drop_thinking_signature",
        protocol: "anthropic-messages",
        suites: ["thinking"],
        verify: (d) =>
          expect(
            d.cases.some(
              (c) =>
                c.ruleId === "LC-THINK-002" &&
                c.assertions.some((a) => !a.passed && a.id === "sig_returned"),
            ),
          ).toBe(true),
      },
      {
        mode: "ignore_thinking_effort",
        protocol: "anthropic-messages",
        suites: ["thinking"],
        verify: (d) =>
          expect(
            d.cases.some(
              (c) =>
                c.ruleId === "LC-THINK-001" &&
                c.assertions.some((a) => !a.passed && a.id === "effort_scales"),
            ),
          ).toBe(true),
      },
      {
        mode: "inflate_usage",
        protocol: "openai-chat",
        suites: ["usage"],
        verify: (d) =>
          expect(
            d.cases.some(
              (c) =>
                c.ruleId === "LC-USAGE-001" &&
                c.assertions.some(
                  (a) => !a.passed && a.id === "no_token_inflation",
                ),
            ),
          ).toBe(true),
      },
      {
        mode: "fake_prompt_cache",
        protocol: "anthropic-messages",
        suites: ["usage"],
        verify: (d) =>
          expect(
            d.cases.some(
              (c) =>
                c.ruleId === "LC-USAGE-002" &&
                c.assertions.some(
                  (a) =>
                    !a.passed &&
                    (a.id === "cache_read_reported" ||
                      a.id === "cache_real_speedup"),
                ),
            ),
          ).toBe(true),
      },
      {
        mode: "accept_tampered_signature",
        protocol: "anthropic-messages",
        suites: ["fingerprint"],
        verify: (d) => {
          expect(d.fingerprintReports[0]?.verdict).toBe(
            "confirmed_tampered_or_substituted",
          );
          expect(d.fingerprintReports[0]?.flags).toContain(
            "tampered_signature_accepted",
          );
        },
      },
      {
        mode: "substitute_model",
        protocol: "anthropic-messages",
        suites: ["fingerprint"],
        verify: (d) => {
          expect(d.fingerprintReports[0]?.flags).toContain(
            "behavioral_substitution_detected",
          );
        },
      },
      {
        mode: "truncate_context",
        protocol: "anthropic-messages",
        suites: ["fingerprint"],
        verify: (d) => {
          expect(d.fingerprintReports[0]?.flags).toContain("context_truncated");
        },
      },
      {
        mode: "mid_conversation_swap",
        protocol: "anthropic-messages",
        suites: ["fingerprint"],
        verify: (d) => {
          expect(d.fingerprintReports[0]?.flags).toContain(
            "mid_conversation_swap_detected",
          );
        },
      },
      {
        mode: "probabilistic_mixing",
        protocol: "anthropic-messages",
        suites: ["fingerprint"],
        verify: (d) => {
          expect(d.fingerprintReports[0]?.flags).toContain(
            "probabilistic_mixing",
          );
        },
      },
      {
        mode: "corrupt_media",
        protocol: "openai-chat",
        suites: ["multimodal"],
        verify: (d) =>
          expect(
            d.cases.some(
              (c) =>
                c.ruleId === "LC-MM-001" &&
                c.assertions.some(
                  (a) =>
                    !a.passed &&
                    (a.id === "image_valid_binary" ||
                      a.id === "tts_ok" ||
                      a.id === "video_container"),
                ),
            ),
          ).toBe(true),
      },
    ];

    for (const check of faultChecks) {
      mock.setMode(check.mode);
      const handle = await engine.startRun({
        baseUrl: mockBaseUrl,
        apiKey: "sk-fault-check",
        models: ["claude-opus-4-6"],
        protocols: [check.protocol],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "standard",
        suites: check.suites,
        concurrency: 2,
        budget: { maxUsd: 2.0, maxTokens: 200_000, timeoutMs: 60_000 },
        fingerprint: {
          depth:
            check.mode === "mid_conversation_swap" ||
            check.mode === "probabilistic_mixing"
              ? "standard"
              : "quick",
          samplesPerCell: 3,
          contextDepths: [500, 1200, 2000],
          batchConsistencyRuns: 5,
        },
        multimodal: {
          modalities: ["image-gen", "audio-tts", "video-gen"],
          pollIntervalMs: 10,
          pollTimeoutMs: 2000,
        },
      });
      const summary = await handle.done;
      expect(summary.caseFailed + summary.caseWarned).toBeGreaterThan(0);
      const detail = engine.getRun(summary.id)!;
      try {
        check.verify(detail);
      } catch (err) {
        throw new Error(
          `Fault check failed for mode=${check.mode}: ${err instanceof Error ? err.message : String(err)} | cases=${JSON.stringify(detail.cases.map((c) => ({ id: c.caseId, ruleId: c.ruleId, status: c.status, failedAsserts: c.assertions.filter((a) => !a.passed).map((a) => a.id), diags: c.diagnostics.map((d) => d.category) })))} | fp=${JSON.stringify(detail.fingerprintReports.map((f) => ({ verdict: f.verdict, flags: f.flags })))}`,
          { cause: err },
        );
      }
    }
  });

  test("executes multi-model concurrent runs with strictly unique caseIds and isolated wire exchanges", async () => {
    mock.setMode("healthy");
    const run = await (
      await engine.startRun({
        baseUrl: mockBaseUrl,
        apiKey: "sk-multimodel-secret-1234",
        models: ["claude-opus-4-6", "gpt-5"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "smoke",
        suites: ["protocol"],
        concurrency: 4,
      })
    ).done;
    expect(run.status).toBe("completed");
    const detail = engine.getRun(run.id)!;
    const caseIds = detail.cases.map((c) => c.caseId);
    expect(new Set(caseIds).size).toBe(caseIds.length);
    expect(caseIds.some((id) => id.includes("@claude-opus-4-6"))).toBe(true);
    expect(caseIds.some((id) => id.includes("@gpt-5"))).toBe(true);
    // Verify each case's wireIds are disjoint (per-case wire isolation under concurrency)
    const seenWires = new Set<string>();
    for (const c of detail.cases) {
      expect(c.wireIds.length).toBeGreaterThan(0);
      for (const wid of c.wireIds) {
        expect(seenWires.has(wid)).toBe(false);
        seenWires.add(wid);
      }
    }
  });

  test("enforces hard budget circuit breaker and diffs two runs cleanly", async () => {
    mock.setMode("healthy");
    const runA = await (
      await engine.startRun({
        baseUrl: mockBaseUrl,
        apiKey: "sk-diff-a",
        models: ["claude-opus-4-6"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "smoke",
        concurrency: 1,
      })
    ).done;

    mock.setMode("http_200_empty");
    const runB = await (
      await engine.startRun({
        baseUrl: mockBaseUrl,
        apiKey: "sk-diff-b",
        models: ["claude-opus-4-6"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "smoke",
        concurrency: 1,
      })
    ).done;

    const diff = engine.diffRuns(runA.id, runB.id);
    expect(diff.regressions.length).toBeGreaterThan(0);
    expect(diff.overallDelta).toBeLessThan(0);

    // Budget circuit breaker triggers when maxUsd is tiny
    mock.setMode("healthy");
    const budgetRun = await (
      await engine.startRun({
        baseUrl: mockBaseUrl,
        apiKey: "sk-budget",
        models: ["claude-opus-4-6"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "standard",
        concurrency: 1,
        budget: { maxUsd: 0.000001, maxTokens: 10, timeoutMs: 30_000 },
      })
    ).done;
    expect(budgetRun.status).toBe("budget_exceeded");
  });

  test("runs monitors, builds heatmap, dispatches alert webhook, and invokes @renxqoo/toolkit runtime", async () => {
    mock.setMode("healthy");
    const runtime = createLLMCheckRuntime(engine);
    const doctorRes = await runtime.invoke({ tool: "doctor" });
    expect(doctorRes.ok).toBe(true);

    const webhooksReceived: unknown[] = [];
    const fakeWebhookFetch = (async (
      _url: string | URL | Request,
      init?: RequestInit,
    ) => {
      webhooksReceived.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const mon = engine.createMonitor({
      name: "mon-healthy",
      targetName: "healthy-relay",
      model: "claude-opus-4-6",
      protocol: "openai-chat",
      intervalSec: 60,
      preset: "smoke",
      enabled: true,
      webhooks: [{ url: "https://hooks.example.com/alert", format: "feishu" }],
      consecutiveFailureThreshold: 1,
    });

    const tickOk = await engine.runMonitorTick(mon.id, fakeWebhookFetch);
    expect(tickOk?.available).toBe(true);
    expect(webhooksReceived.length).toBe(0);

    mock.setMode("http_200_empty");
    const tickFail = await engine.runMonitorTick(mon.id, fakeWebhookFetch);
    expect(tickFail?.available).toBe(false);
    expect(webhooksReceived.length).toBe(1);

    const heatmap = engine.getMonitorHeatmap(mon.id, "24h");
    expect(heatmap.totalChecks).toBe(2);
    expect(heatmap.overallAvailability).toBe(0.5);

    // Crash recovery check on a fresh store
    const crashDir = mkdtempSync(join(tmpdir(), "rp-crash-"));
    try {
      const s1 = new SqliteStore({
        dataDir: crashDir,
        dbPath: join(crashDir, "c.db"),
      });
      s1.createRun({
        id: "run_zombie_1",
        targetId: null,
        targetName: "x",
        config: {
          models: ["gpt-5"],
          protocols: ["openai-chat"],
          crossProtocolMatrix: false,
          drivers: ["raw"],
          preset: "smoke",
          concurrency: 1,
        },
        budgetLimitUsd: 1,
        caseTotal: 1,
        scorecard: emptyScorecard(),
      });
      s1.close();

      const s2 = new SqliteStore({
        dataDir: crashDir,
        dbPath: join(crashDir, "c.db"),
      });
      expect(s2.recoverInterruptedRuns()).toBe(1);
      expect(s2.getRunDetail("run_zombie_1")?.status).toBe(
        "aborted_on_restart",
      );
      s2.close();
    } finally {
      rmSync(crashDir, { recursive: true, force: true });
    }
  });

  test("detects fake_streaming, hidden_system_prompt, corrupt_embedding_dim, context_linearity_cliff, handles flakeRetries & archives all 5 long-task templates + Golden Baselines", async () => {
    // 1. Fake streaming
    mock.setMode("fake_streaming");
    const fakeRun = await (
      await engine.startRun({
        baseUrl: mockBaseUrl,
        apiKey: "sk-whitebox-1",
        models: ["claude-opus-4-6"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "smoke",
        concurrency: 1,
      })
    ).done;
    const fakeDetail = engine.getRun(fakeRun.id)!;
    const streamCase = fakeDetail.cases.find((c) =>
      c.caseId.endsWith(".streaming"),
    )!;
    expect(streamCase.status).toBe("failed");
    expect(streamCase.waterfall?.fakeStreamingDetected).toBe(true);
    expect(
      streamCase.diagnostics.some(
        (d) => d.category === "FAKE_STREAMING_BUFFERED",
      ),
    ).toBe(true);

    // 2. Hidden system prompt injection
    mock.setMode("hidden_system_prompt");
    const hiddenRun = await (
      await engine.startRun({
        baseUrl: mockBaseUrl,
        apiKey: "sk-whitebox-2",
        models: ["claude-opus-4-6"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "standard",
        suites: ["prompt-integrity"],
        rubric: "strict-official",
        concurrency: 1,
      })
    ).done;
    expect(hiddenRun.caseFailed).toBeGreaterThan(0);
    expect(hiddenRun.rubricId).toBe("strict-official");

    // 3. Corrupt embeddings dimension
    mock.setMode("corrupt_embedding_dim");
    const embRun = await (
      await engine.startRun({
        baseUrl: mockBaseUrl,
        apiKey: "sk-whitebox-3",
        models: ["claude-opus-4-6"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "standard",
        suites: ["embeddings"],
        concurrency: 1,
      })
    ).done;
    expect(embRun.caseFailed).toBe(1);

    // 4. Context linearity cliff (R^2 / slope collapse)
    mock.setMode("context_linearity_cliff");
    const cliffRun = await (
      await engine.startRun({
        baseUrl: mockBaseUrl,
        apiKey: "sk-whitebox-4",
        models: ["claude-opus-4-6"],
        protocols: ["anthropic-messages"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "standard",
        suites: ["fingerprint"],
        fingerprint: {
          depth: "standard",
          samplesPerCell: 2,
          contextDepths: [1000, 3000, 6000],
          batchConsistencyRuns: 2,
        },
        concurrency: 1,
      })
    ).done;
    const cliffDetail = engine.getRun(cliffRun.id)!;
    expect(cliffDetail.fingerprintReports[0]?.flags).toContain(
      "context_linearity_cliff",
    );

    // 5. Flake retries classify transient 503 -> 200 recovery as "flaky"
    mock.setMode("flaky_once");
    const flakyRun = await (
      await engine.startRun({
        baseUrl: mockBaseUrl,
        apiKey: "sk-whitebox-5",
        models: ["claude-opus-4-6"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "smoke",
        flakeRetries: 1,
        traceMode: "full",
        concurrency: 1,
      })
    ).done;
    expect(flakyRun.caseFlaky).toBeGreaterThan(0);
    expect(flakyRun.traceMode).toBe("full");
    const flakyDetail = engine.getRun(flakyRun.id)!;
    const flakyCase = flakyDetail.cases.find((c) => c.status === "flaky")!;
    expect(flakyCase.attempts).toBe(2);
    expect(flakyCase.diagnostics.length).toBeGreaterThan(0);
    expect(flakyCase.reproCurl).toBeDefined();

    // 6. All 5 long-task templates verified + trajectory & sandbox diffs persisted + Golden Baselines
    mock.setMode("healthy");
    const longRun = await (
      await engine.startRun({
        baseUrl: mockBaseUrl,
        apiKey: "sk-whitebox-6",
        models: ["claude-opus-4-6"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "stress",
        suites: ["long-task"],
        longTask: {
          steps: 2,
          templates: [
            "repo-bugfix",
            "parallel-tools",
            "deterministic-chain",
            "long-output",
            "thinking-debug",
          ],
          contextPressureTokens: 0,
          stepTimeoutMs: 15_000,
        },
        concurrency: 2,
      })
    ).done;
    expect(longRun.caseFailed).toBe(0);
    const artifacts = engine.listCaseArtifacts(longRun.id);
    expect(artifacts.length).toBe(5);
    const bugfixArt = artifacts.find((a) => a.template === "repo-bugfix")!;
    expect(bugfixArt.objectivePassed).toBe(true);
    expect(bugfixArt.fileDiffs.some((d) => d.path === "src/math.ts")).toBe(
      true,
    );

    // Golden baseline pin + diff
    const bl = engine.setBaseline({
      name: "golden-v1",
      runId: longRun.id,
      notes: "Healthy baseline",
    });
    expect(bl.name).toBe("golden-v1");
    expect(engine.listBaselines().some((b) => b.name === "golden-v1")).toBe(
      true,
    );
    const blDiff = engine.diffWithBaseline("golden-v1", fakeRun.id);
    expect(blDiff.runIdA).toBe(longRun.id);
    expect(engine.deleteBaseline("golden-v1")).toBe(true);
  });
});

test("failed attempts reconcile steps, terminal and SSE meters exactly once", async () => {
  const { BudgetGuard } = await import("../src/budget.ts");
  const { extractUsageFromWires } = await import("../src/engine.ts");
  for (let partial = 0; partial <= 20; partial++) {
    const abort = new AbortController();
    const guard = new BudgetGuard(
      { maxTokens: 22, maxUsd: 100, timeoutMs: 10000 },
      abort,
    );
    const attempt = guard.beginAttempt("fixture", "anthropic-messages");
    attempt.record("fixture", { inputTokens: partial });
    const wire = extractUsageFromWires([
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
    ]);
    attempt.reconcile(wire);
    expect(abort.signal.aborted).toBe(true);
    attempt.reconcile({ inputTokens: 20, outputTokens: 3 });
    expect(guard.snapshot().totalTokens).toBe(23);
  }
});

test("overlapping attempt counters are order independent and scoped to a single attempt", async () => {
  const { BudgetGuard } = await import("../src/budget.ts");
  for (const reversed of [false, true]) {
    for (let n = 0; n <= 20; n++) {
      const guard = new BudgetGuard(
        { maxTokens: 1000, maxUsd: 10, timeoutMs: 10000 },
        new AbortController(),
      );
      const a = guard.beginAttempt("fixture", "anthropic-messages");
      const b = guard.beginAttempt("fixture", "anthropic-messages");
      a.record("fixture", {
        inputTokens: 1,
        cacheReadInputTokens: n,
        estimatedCostUsd: 0.01,
      });
      const wire = { inputTokens: 20, outputTokens: n, estimatedCostUsd: 0.03 };
      const sdk = { inputTokens: 15, outputTokens: 12, estimatedCostUsd: 0.02 };
      a.reconcile(reversed ? sdk : wire);
      b.reconcile(sdk);
      a.reconcile(reversed ? wire : sdk);
      a.reconcile(wire);
      b.reconcile(sdk);
      expect(guard.snapshot()).toMatchObject({
        totalInputTokens: 15 + Math.max(20, 1 + n),
        totalOutputTokens: 12 + Math.max(n, 12),
        estimatedCostUsd: 0.05,
      });
    }
  }
});

test("executeSingleCase enriches missing cache usage and backfills per-step Codex usage from compact SSE wires", async () => {
  const { executeSingleCase } = await import("../src/services/case-runner.ts");
  const { BudgetGuard } = await import("../src/budget.ts");
  const { RunEventChannel } = await import("../src/event-channel.ts");
  const { ConnectionResolver, ProxySessionManager } =
    await import("../src/index.ts");
  const { WireAuditProxy } = await import("@llmcheck/wire-proxy");
  const { DriverRegistry } = await import("@llmcheck/drivers");
  const { FingerprintProfileRegistry } = await import("@llmcheck/fingerprint");
  const { RunPlanInputSchema } = await import("@llmcheck/spec");

  // Simulate 3 oversized (>20KB) Responses SSE turns: 1 preamble discovery + 1 tool_call + 1 final answer
  const turnUsages = [
    { input: 8096, cached: 0, out: 45 },
    { input: 8245, cached: 8093, out: 46 },
    { input: 8899, cached: 8834, out: 7 },
  ];
  let reqIndex = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      const u = turnUsages[reqIndex++] ?? turnUsages.at(-1)!;
      const enc = new TextEncoder();
      const bigTools = Array.from({ length: 20 }, (_, i) => ({
        name: `t_${i}`,
        description: "X".repeat(1200),
      }));
      const completed = {
        type: "response.completed",
        response: {
          id: `resp_${reqIndex}`,
          model: "gpt-6.3-astra",
          status: "completed",
          tools: bigTools,
          usage: {
            input_tokens: u.input,
            input_tokens_details: { cached_tokens: u.cached },
            output_tokens: u.out,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: u.input + u.out,
          },
        },
      };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            enc.encode(
              `event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
  });

  const dir = mkdtempSync(join(tmpdir(), "rp-codex-backfill-"));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
  });
  const proxy = new WireAuditProxy();
  const resolver = new ConnectionResolver({
    store: engine.store,
    allowEnvRefs: false,
    allowStoredEnvRefs: false,
  });
  const proxySession = new ProxySessionManager({
    proxy,
    connectionResolver: resolver,
    maxConcurrentRuns: 2,
    blockPrivateNetwork: false,
  });
  await proxySession.ensureProxyStarted();

  try {
    const plan = RunPlanInputSchema.parse({
      baseUrl: `${server.url.origin}/v1`,
      apiKey: "sk-test-key",
      models: ["gpt-6.3-astra"],
      protocols: ["openai-responses"],
      preset: "standard",
      suites: ["long-task"],
      drivers: ["codex-sdk"],
      traceMode: "compact",
      longTask: { steps: 1, templates: ["cursor-chain"] },
    });
    const conn = {
      targetId: null,
      targetName: "mock-codex",
      baseUrl: `${server.url.origin}/v1`,
      apiKey: "sk-test-key",
      headers: {},
      queryParams: {},
      authOverrides: {},
    };
    const abortController = new AbortController();
    const budgetGuard = new BudgetGuard(
      { maxUsd: 5, maxTokens: 500_000, timeoutMs: 30_000 },
      abortController,
      () => undefined,
    );
    const channel = new RunEventChannel(() => []);

    const result = await executeSingleCase({
      runId: "run_codex_backfill",
      seq: 0,
      def: {
        suiteId: "long-task",
        caseId: "long_task.openai-responses.codex-sdk.cursor-chain",
        title: "Codex cursor-chain",
        protocol: "openai-responses",
        driver: "codex-sdk",
        model: "gpt-6.3-astra",
        estimatedTokens: 1000,
        run: async (ctx) => {
          for (let i = 0; i < 3; i++) {
            const resp = await fetch(`${ctx.proxyBaseUrl}/v1/responses`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ model: "gpt-6.3-astra", stream: true }),
            });
            await resp.text();
          }
          return {
            status: "passed",
            assertions: [
              {
                id: "ok",
                name: "ok",
                passed: true,
                severity: "info",
                message: "ok",
              },
            ],
            // Simulate SDK that reported input/output without cacheReadInputTokens
            usage: {
              inputTokens: 8096 + 8245 + 8899,
              outputTokens: 45 + 46 + 7,
            },
            metrics: {
              stepsExecuted: 1,
              targetSteps: 1,
              steps: [
                {
                  stepIndex: 0,
                  action: "tool_call",
                  toolCallsCount: 1,
                  durationMs: 6000,
                  ok: true,
                  usage: {},
                  summary: "Matched cursor 1",
                },
                {
                  stepIndex: 1,
                  action: "answer",
                  toolCallsCount: 0,
                  durationMs: 2500,
                  ok: true,
                  usage: {},
                  summary: "Receipt matched",
                },
              ],
            },
          };
        },
      },
      input: plan,
      conn,
      knownSecrets: ["sk-test-key"],
      rubric: engine.listRubrics()[0]!,
      traceMode: "compact",
      flakeRetries: 0,
      sandboxesDir: engine.sandboxesDir,
      store: engine.store,
      proxySession,
      driverRegistry: new DriverRegistry(),
      fingerprintRegistry: new FingerprintProfileRegistry(),
      budgetGuard,
      abortController,
      channel,
      emitEvent: () => undefined,
      onFingerprintReport: () => undefined,
    });

    expect(result.usage).toMatchObject({
      inputTokens: 25240,
      outputTokens: 98,
      cacheReadInputTokens: 8093 + 8834,
    });
    // Independent metadata-only replies never combine to a streaming decode window.
    expect(result.ttftMs).toBeUndefined();
    expect(result.waterfall?.decodeTps).toBeUndefined();
    const steps = result.metrics.steps as Array<{
      stepIndex: number;
      usage?: {
        inputTokens?: number;
        cacheReadInputTokens?: number;
        outputTokens?: number;
      };
    }>;
    // Step 0 merges leading discovery call (8096/0) + first tool call (8245/8093)
    expect(steps[0]?.usage).toMatchObject({
      inputTokens: 8096 + 8245,
      cacheReadInputTokens: 8093,
      outputTokens: 45 + 46,
    });
    // Step 1 maps 1-to-1 to the final answer turn (8899/8834)
    expect(steps[1]?.usage).toMatchObject({
      inputTokens: 8899,
      cacheReadInputTokens: 8834,
      outputTokens: 7,
    });

    // Guard 1: usage-suite Anthropic linear-billing must NOT have wire cache tokens grafted onto already-effective inputTokens
    // Use turnUsages[1] (input=8245, cached=8093) so non-zero wire cache genuinely exercises the suiteId === "usage" guard.
    reqIndex = 1;
    const usageResult = await executeSingleCase({
      runId: "run_usage_no_double",
      seq: 1,
      def: {
        suiteId: "usage",
        caseId: "usage.anthropic-messages.linear_billing",
        title: "Linear billing guard",
        protocol: "anthropic-messages",
        driver: "raw",
        model: "claude-opus-4-6",
        estimatedTokens: 1000,
        run: async (ctx) => {
          const resp = await fetch(`${ctx.proxyBaseUrl}/v1/responses`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "claude-opus-4-6", stream: true }),
          });
          await resp.text();
          return {
            status: "passed",
            assertions: [
              {
                id: "ok",
                name: "ok",
                passed: true,
                severity: "info",
                message: "ok",
              },
            ],
            // Already aggregated effective input matching wire inputTokens (8245) without cache split
            usage: { inputTokens: 8245, outputTokens: 46 },
          };
        },
      },
      input: plan,
      conn,
      knownSecrets: ["sk-test-key"],
      rubric: engine.listRubrics()[0]!,
      traceMode: "compact",
      flakeRetries: 0,
      sandboxesDir: engine.sandboxesDir,
      store: engine.store,
      proxySession,
      driverRegistry: new DriverRegistry(),
      fingerprintRegistry: new FingerprintProfileRegistry(),
      budgetGuard,
      abortController,
      channel,
      emitEvent: () => undefined,
      onFingerprintReport: () => undefined,
    });
    expect(usageResult.usage).toEqual({ inputTokens: 8245, outputTokens: 46 });

    // Guard 2: flakeRetries scopes usage, steps, and waterfall to final attempt AND enriches mergeUsage-zeroed cache fields
    reqIndex = 0;
    let attemptNum = 0;
    const flakeResult = await executeSingleCase({
      runId: "run_flake_scope",
      seq: 2,
      def: {
        suiteId: "long-task",
        caseId: "long_task.openai-responses.codex-sdk.flake",
        title: "Flake scope guard",
        protocol: "openai-responses",
        driver: "codex-sdk",
        model: "gpt-6.3-astra",
        estimatedTokens: 1000,
        run: async (ctx) => {
          attemptNum += 1;
          const resp = await fetch(`${ctx.proxyBaseUrl}/v1/responses`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-6.3-astra", stream: true }),
          });
          await resp.text();
          if (attemptNum === 1) {
            return {
              status: "failed",
              assertions: [
                {
                  id: "ok",
                  name: "ok",
                  passed: false,
                  severity: "error",
                  message: "transient",
                },
              ],
            };
          }
          return {
            status: "passed",
            assertions: [
              {
                id: "ok",
                name: "ok",
                passed: true,
                severity: "info",
                message: "ok",
              },
            ],
            // Simulate mergeUsage-zeroed cacheReadInputTokens matching wire inputTokens (8245)
            usage: {
              inputTokens: 8245,
              outputTokens: 46,
              cacheReadInputTokens: 0,
            },
            metrics: {
              steps: [
                {
                  stepIndex: 0,
                  action: "codex_thread",
                  toolCallsCount: 1,
                  durationMs: 2500,
                  ok: true,
                  usage: {
                    inputTokens: 8245,
                    outputTokens: 46,
                    cacheReadInputTokens: 0,
                  },
                  summary: "Done",
                },
              ],
            },
          };
        },
      },
      input: plan,
      conn,
      knownSecrets: ["sk-test-key"],
      rubric: engine.listRubrics()[0]!,
      traceMode: "compact",
      flakeRetries: 1,
      sandboxesDir: engine.sandboxesDir,
      store: engine.store,
      proxySession,
      driverRegistry: new DriverRegistry(),
      fingerprintRegistry: new FingerprintProfileRegistry(),
      budgetGuard,
      abortController,
      channel,
      emitEvent: () => undefined,
      onFingerprintReport: () => undefined,
    });
    expect(flakeResult.status).toBe("flaky");
    expect(flakeResult.usage).toMatchObject({
      inputTokens: 8245,
      outputTokens: 46,
      cacheReadInputTokens: 8093,
    });
    expect(
      (
        flakeResult.metrics.steps as Array<{
          usage?: { cacheReadInputTokens?: number };
        }>
      )[0]?.usage?.cacheReadInputTokens,
    ).toBe(8093);
    expect(flakeResult.waterfall?.frameCount).toBe(1);
  } finally {
    await proxySession.stop();
    await engine.dispose();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BudgetGuard allows unbounded tokens when maxTokens is omitted while enforcing maxUsd, and RunOrchestrator honors optional timeoutMs and cancelRun", async () => {
  const { BudgetGuard } = await import("../src/budget.ts");

  // 1. BudgetGuard without maxTokens or timeoutMs never trips token cap, only maxUsd
  const abort = new AbortController();
  const guard = new BudgetGuard({ maxUsd: 0.5 }, abort);
  guard.record(
    "fixture",
    { inputTokens: 800_000, outputTokens: 200_000, estimatedCostUsd: 0.1 },
    "openai-chat",
  );
  expect(guard.isExceeded()).toBe(false);
  expect(abort.signal.aborted).toBe(false);
  expect(guard.snapshot().totalTokens).toBe(1_000_000);

  guard.record(
    "fixture",
    { inputTokens: 100, outputTokens: 50, estimatedCostUsd: 0.45 },
    "openai-chat",
  );
  expect(guard.isExceeded()).toBe(true);
  expect(abort.signal.aborted).toBe(true);
  expect(guard.getReason()).toContain("exceeded budget limit $0.5000");

  // 2. RunOrchestrator: omitting timeoutMs leaves the run uncapped until done or cancelled;
  // passing explicit timeoutMs still aborts with "Run timed out after ...ms"
  const dir = mkdtempSync(join(tmpdir(), "rp-core-optional-timeout-"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const delayMs = req.headers.get("x-test-delay-ms");
      if (delayMs) {
        await new Promise((resolve) => setTimeout(resolve, Number(delayMs)));
      }
      return Response.json({
        id: "chatcmpl-opt-timeout",
        object: "chat.completion",
        model: "gpt-5",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "PONG" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });
    },
  });

  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
  });

  try {
    // 2a. Explicit timeoutMs still fires and records errorMessage
    const timedOutHandle = await engine.startRun(
      RunRequestSchema.parse({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "sk-test",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        drivers: ["raw"],
        suites: ["scenario"],
        headers: { "x-test-delay-ms": "250" },
        scenarios: {
          cases: [
            {
              id: "slow",
              prompt: "Ping",
              streams: [false],
              expectedText: "PONG",
            },
          ],
        },
        budget: { maxUsd: 1, timeoutMs: 40 },
      }),
    );
    const timedOutSummary = await timedOutHandle.done;
    expect(timedOutSummary.status).toBe("failed");
    expect(timedOutSummary.errorMessage).toBe("Run timed out after 40ms");

    const timedOutDetail = engine.getRun(timedOutHandle.runId)!;
    const coreMd = formatReportMarkdown(timedOutDetail, "zh");
    expect(coreMd).toContain("Run timed out after 40ms");
    const coreHtml = formatReportHtml(timedOutDetail, { locale: "zh" });
    expect(coreHtml).toContain("Run timed out after 40ms");
    expect(coreHtml).toContain("Termination Reason");

    // 2a-bis. A budget patch inherits the other limits. An explicit deadline replaces the saved one.
    const ts = engine.createTestSet(
      TestSetCreateInputSchema.parse({
        name: "budget-override-ts",
        title: "Budget Override TestSet",
        definition: {
          defaults: {
            protocols: ["openai-chat"],
            drivers: ["raw"],
            budget: { maxUsd: 2.5, timeoutMs: 40 },
          },
          cases: [
            {
              id: "ping",
              prompt: "Ping",
              streams: [false],
              rules: [
                {
                  id: "r1",
                  field: "output.text",
                  op: "contains",
                  target: "PONG",
                },
              ],
            },
          ],
        },
      }),
    );
    for (const timeoutMs of [undefined, 500]) {
      const overrideHandle = await engine.startRun({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "sk-test",
        models: ["gpt-5"],
        testSetName: ts.name,
        headers: { "x-test-delay-ms": "80" },
        budget: { maxUsd: 1, timeoutMs },
      });
      const overrideSummary = await overrideHandle.done;
      expect(overrideSummary.status).toBe(timeoutMs ? "completed" : "failed");
      expect(overrideSummary.errorMessage).toBe(
        timeoutMs ? undefined : "Run timed out after 40ms",
      );
      expect(overrideSummary.budgetLimitUsd).toBe(1);
    }

    // 2b. Omitting timeoutMs completes without auto-timeout, and manual cancelRun works cleanly
    const uncappedHandle = await engine.startRun(
      RunRequestSchema.parse({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "sk-test",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        drivers: ["raw"],
        suites: ["scenario"],
        headers: { "x-test-delay-ms": "80" },
        scenarios: {
          cases: [
            {
              id: "ok",
              prompt: "Ping",
              streams: [false],
              expectedText: "PONG",
            },
          ],
        },
        budget: { maxUsd: 1 },
      }),
    );
    const uncappedSummary = await uncappedHandle.done;
    expect(uncappedSummary.status).toBe("completed");
    expect(uncappedSummary.errorMessage).toBeUndefined();

    const cancelHandle = await engine.startRun(
      RunRequestSchema.parse({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "sk-test",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        drivers: ["raw"],
        suites: ["scenario"],
        headers: { "x-test-delay-ms": "500" },
        scenarios: {
          cases: [
            {
              id: "cancellable",
              prompt: "Ping",
              streams: [false],
              expectedText: "PONG",
            },
          ],
        },
        budget: { maxUsd: 1 },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    const cancelledSummary = await engine.cancelRun(
      cancelHandle.runId,
      "User stopped",
    );
    expect(cancelledSummary.status).toBe("cancelled");
  } finally {
    await engine.dispose();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prompt_cache probe sends sticky prompt_cache_key with 400 fallback, omits cacheSpeedupRatio on zero-hit runs, and aligns waterfall to best warm turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rp-core-prompt-cache-"));
  const seenKeys: Array<string | undefined> = [];
  let mode: "zero_hit" | "reject_key" = "zero_hit";
  let turnIndex = 0;

  const makeResponsesSse = (cachedTokens: number) => {
    const frames = [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_pc", status: "in_progress" } })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "S9" })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_pc",
          status: "completed",
          usage: {
            input_tokens: 4091,
            input_tokens_details: { cached_tokens: cachedTokens },
            output_tokens: 4,
            total_tokens: 4095,
          },
        },
      })}\n\n`,
    ].join("");
    return new Response(frames, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as Record<string, unknown>;
      const key =
        typeof body.prompt_cache_key === "string"
          ? body.prompt_cache_key
          : undefined;
      seenKeys.push(key);

      if (mode === "reject_key" && key !== undefined) {
        return Response.json(
          { error: { message: "Unknown parameter: 'prompt_cache_key'" } },
          { status: 400 },
        );
      }

      const idx = turnIndex++;
      if (mode === "zero_hit") {
        // Turn 1: 90ms, Turn 2: 140ms (slowest), Turn 3: 30ms (fastest) — ALL 0 cached_tokens
        const delayMs = idx === 0 ? 90 : idx === 1 ? 140 : 30;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return makeResponsesSse(0);
      }

      // mode === "reject_key": Turn 1 cold 90ms (0 cached), Turn 2 warm 70ms (0 cached), Turn 3 warm 25ms (3968 cached)
      const delayMs = idx === 0 ? 90 : idx === 1 ? 70 : 25;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return makeResponsesSse(idx === 2 ? 3968 : 0);
    },
  });

  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
  });

  try {
    const cacheTs = engine.createTestSet(
      TestSetCreateInputSchema.parse({
        name: "prompt-cache-speedup-bar",
        title: "Prompt Cache Speedup Bar",
        definition: {
          defaults: {
            protocols: ["openai-responses"],
            drivers: ["raw"],
            budget: { maxUsd: 2 },
          },
          probes: [
            {
              id: "pc",
              suite: "usage",
              includeRules: ["LC-USAGE-002"],
              required: true,
            },
          ],
          standard: {
            rules: [
              {
                id: "r-speedup",
                label: "Cache Speedup >= 1.1x",
                field: "cache.speedupRatio",
                op: ">=",
                target: 1.1,
                severity: "warn",
                missingPolicy: "warn",
                weight: 50,
              },
            ],
          },
        },
      }),
    );

    // 1. Zero cache hit: sticky prompt_cache_key sent on all 3 turns, NO bogus cacheSpeedupRatio,
    // waterfall aligns with faster turn 3 rather than slow turn 2, and speedup rule warns instead of passing.
    const zeroHandle = await engine.startRun(
      RunRequestSchema.parse({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "sk-test",
        models: ["gpt-6.3-astra"],
        testSetName: cacheTs.name,
      }),
    );
    const zeroSummary = await zeroHandle.done;
    const zeroDetail = engine.getRun(zeroHandle.runId)!;
    const zeroCase = zeroDetail.cases[0]!;

    expect(seenKeys).toHaveLength(3);
    expect(seenKeys[0]).toMatch(/^llmcheck-[a-f0-9]{24}$/);
    expect(seenKeys[1]).toBe(seenKeys[0]);
    expect(seenKeys[2]).toBe(seenKeys[0]);
    expect(zeroCase.usageAudit?.cacheReadObserved).toBe(false);
    expect(zeroCase.usageAudit?.cacheSpeedupRatio).toBeUndefined();
    expect(zeroSummary.economics?.cacheSpeedupRatio).toBeUndefined();
    expect(zeroCase.metrics.promptCacheKey).toBe(seenKeys[0]);
    expect((zeroCase.waterfall?.ttftMs ?? 999) < 100).toBe(true);

    const speedupRule = zeroDetail.evaluation?.ruleResults.find(
      (r) => r.ruleId === "r-speedup",
    );
    expect(speedupRule?.passed).toBe(false);
    expect(speedupRule?.status).toBe("warn");

    // 2. Strict relay rejecting prompt_cache_key with HTTP 400 falls back cleanly,
    // picks cache-hitting Turn 3 as bestWarmTurn, and records true cacheSpeedupRatio > 1.
    seenKeys.length = 0;
    turnIndex = 0;
    mode = "reject_key";

    const fallbackHandle = await engine.startRun(
      RunRequestSchema.parse({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "sk-test",
        models: ["gpt-6.3-astra"],
        testSetName: cacheTs.name,
      }),
    );
    const fallbackSummary = await fallbackHandle.done;
    const fallbackDetail = engine.getRun(fallbackHandle.runId)!;
    const fallbackCase = fallbackDetail.cases[0]!;

    // Turn 1 attempted with key (400), then retried without key + turns 2 & 3 without key
    expect(seenKeys).toHaveLength(4);
    expect(seenKeys[0]).toMatch(/^llmcheck-[a-f0-9]{24}$/);
    expect(seenKeys.slice(1)).toEqual([undefined, undefined, undefined]);
    expect(fallbackCase.status).toBe("passed");
    expect(fallbackCase.usageAudit?.cacheReadObserved).toBe(true);
    expect(fallbackCase.usageAudit?.reported.cacheReadInputTokens).toBe(3968);
    expect((fallbackCase.usageAudit?.cacheSpeedupRatio ?? 0) > 1.5).toBe(true);
    expect((fallbackSummary.economics?.cacheSpeedupRatio ?? 0) > 1.5).toBe(
      true,
    );
    expect(fallbackCase.metrics.promptCacheKey).toBeUndefined();
  } finally {
    await engine.dispose();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prompt_cache injects unique session nonce, catches fabricated Turn-1 cache hits, and keeps global cacheSavingsPct aligned", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llmcheck-fake-turn1-cache-"));
  const seenSystemPrefixes: string[] = [];
  const turnCountByModel = new Map<string, number>();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/v1/chat/completions") {
        return new Response("Not found", { status: 404 });
      }
      const body = (await req.json()) as {
        model: string;
        messages: Array<{ role: string; content: string }>;
      };
      const sys = body.messages.find((m) => m.role === "system")?.content ?? "";
      seenSystemPrefixes.push(sys.slice(0, 80));
      const sessionKey = `${body.model}::${sys.slice(0, 80)}`;
      const turn = (turnCountByModel.get(sessionKey) ?? 0) + 1;
      turnCountByModel.set(sessionKey, turn);

      // Simulate 4 models in one run:
      // 1) fake-turn1: claims 4200 cached tokens on brand-new cold Turn 1 (even with faster Turn 2)
      // 2) fake-turn1-err: claims 4200 cached tokens on Turn 1, then Turn 2/3 return HTTP 500
      // 3) genuine: cold Turn 1 (0 cached, 40ms), warm Turn 2/3 (4200 cached, 5ms)
      // 4) nocache: 0 cached on all 3 turns
      if (body.model === "fake-turn1-err" && turn > 1) {
        return Response.json(
          { error: { message: "upstream 500" } },
          { status: 500 },
        );
      }
      let cachedTokens = 0;
      if (body.model === "fake-turn1" || body.model === "fake-turn1-err") {
        cachedTokens = 4200;
        await Bun.sleep(turn === 1 ? 45 : 8);
      } else if (body.model === "genuine") {
        cachedTokens = turn === 1 ? 0 : 4200;
        await Bun.sleep(turn === 1 ? 45 : 5);
      } else {
        await Bun.sleep(8);
      }

      const chunks = [
        `data: ${JSON.stringify({ id: `c_${body.model}_${turn}`, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { content: "S9" }, finish_reason: null }] })}`,
        `data: ${JSON.stringify({ id: `c_${body.model}_${turn}`, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
        `data: ${JSON.stringify({
          id: `c_${body.model}_${turn}`,
          object: "chat.completion.chunk",
          model: body.model,
          choices: [],
          usage: {
            prompt_tokens: 4400,
            completion_tokens: 4,
            total_tokens: 4404,
            prompt_tokens_details: { cached_tokens: cachedTokens },
          },
        })}`,
        "data: [DONE]",
      ];
      return new Response(`${chunks.join("\n\n")}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });

  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
  });

  try {
    const ts = engine.createTestSet(
      TestSetCreateInputSchema.parse({
        name: "cache-integrity-bar",
        title: "Cache Integrity Bar",
        definition: {
          defaults: {
            protocols: ["openai-chat"],
            drivers: ["raw"],
            concurrency: 1,
            flakeRetries: 0,
          },
          probes: [
            {
              id: "prompt-cache",
              suite: "usage",
              includeRules: ["LC-USAGE-002"],
              required: true,
              weight: 100,
            },
          ],
          standard: {
            rules: [
              {
                id: "r-save",
                field: "cache.savingsPct",
                op: ">=",
                target: 10,
                severity: "warn",
                missingPolicy: "warn",
                weight: 100,
              },
            ],
          },
        },
      }),
    );

    const handle = await engine.startRun(
      RunRequestSchema.parse({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "sk-test",
        models: ["fake-turn1", "fake-turn1-err", "genuine", "nocache"],
        testSetName: ts.name,
      }),
    );
    const summary = await handle.done;
    const detail = engine.getRun(handle.runId)!;

    // Each model received a unique [SESSION ...] prefix that stayed identical across its 3 turns
    expect(seenSystemPrefixes).toHaveLength(12);
    const pFake = seenSystemPrefixes.slice(0, 3);
    const pGenuine = seenSystemPrefixes.slice(6, 9);
    expect(pFake[0]).toMatch(
      /SYSTEM SPECIFICATION ARCHIVE \[SESSION [a-f0-9]{16}\]:/,
    );
    expect(pFake[1]).toBe(pFake[0]);
    expect(pFake[2]).toBe(pFake[0]);
    expect(pGenuine[0]).not.toBe(pFake[0]);

    const fakeCase = detail.cases.find((c) => c.model === "fake-turn1")!;
    const fakeErrCase = detail.cases.find((c) => c.model === "fake-turn1-err")!;
    const genuineCase = detail.cases.find((c) => c.model === "genuine")!;
    const noCacheCase = detail.cases.find((c) => c.model === "nocache")!;

    // fake-turn1 MUST fail cache_cold_turn_clean and receive 0 savings & undefined speedup
    expect(fakeCase.status).toBe("failed");
    const coldAssert = fakeCase.assertions.find(
      (a) => a.id === "cache_cold_turn_clean",
    );
    expect(coldAssert?.passed).toBe(false);
    expect(fakeCase.usageAudit?.cacheSavingsPct).toBe(0);
    expect(fakeCase.usageAudit?.cacheSpeedupRatio).toBeUndefined();
    expect(fakeCase.usageAudit?.anomalies.length).toBeGreaterThan(0);

    // fake-turn1-err MUST still catch Turn-1 fabricated cache even when Turn 2/3 fail with 500
    expect(fakeErrCase.status).toBe("failed");
    expect(
      fakeErrCase.assertions.find((a) => a.id === "cache_cold_turn_clean")
        ?.passed,
    ).toBe(false);
    expect(fakeErrCase.usageAudit?.anomalies.length).toBeGreaterThan(0);

    // genuine passes cleanly; nocache warns
    expect(genuineCase.status).toBe("passed");
    expect(noCacheCase.status).toBe("warning");

    // Global cacheHitRatePct & cacheSavingsPct exclude both fake-turn1 and fake-turn1-err:
    // verified cached = 8400, total input = 13200 (fake) + 4400 (fake-err t1) + 13200 (genuine) + 13200 (nocache) = 44000 => 19.1% hit, 19.1% * 0.9 = 17.2% savings
    expect(summary.economics?.cacheHitRatePct).toBe(19.1);
    expect(detail.evaluation?.metrics["cache.hitRatePct"]).toBe(19.1);
    expect(summary.economics?.cacheSavingsPct).toBe(17.2);
    expect(detail.evaluation?.metrics["cache.savingsPct"]).toBe(17.2);
    expect(
      (summary.economics?.cacheSavingsPct ?? 100) <=
        (summary.economics?.cacheHitRatePct ?? 0),
    ).toBe(true);

    // Pure fake-cache single-model run must yield 0% verified cacheHitRatePct (failing Cache Hit Rate >= 40%)
    // and missing cache.speedupRatio (warn) must NOT earn free 60% partial credit
    const fakeOnlyTs = engine.createTestSet(
      TestSetCreateInputSchema.parse({
        name: "fake-cache-bar-check",
        title: "Fake Cache Bar Check",
        definition: {
          defaults: {
            protocols: ["openai-chat"],
            drivers: ["raw"],
            concurrency: 1,
            flakeRetries: 0,
            caseTimeoutMs: 10_000,
          },
          probes: [
            {
              id: "prompt-cache",
              suite: "usage",
              includeRules: ["LC-USAGE-002"],
              required: true,
              weight: 100,
            },
          ],
          standard: {
            rules: [
              {
                id: "r-hit",
                field: "cache.hitRatePct",
                op: ">=",
                target: 40,
                severity: "hard_fail",
                missingPolicy: "fail",
                weight: 50,
              },
              {
                id: "r-speedup",
                field: "cache.speedupRatio",
                op: ">=",
                target: 1.1,
                severity: "warn",
                missingPolicy: "warn",
                weight: 50,
              },
            ],
          },
        },
      }),
    );
    const fakeOnlyHandle = await engine.startRun(
      RunRequestSchema.parse({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "sk-test",
        models: ["fake-turn1"],
        testSetName: fakeOnlyTs.name,
      }),
    );
    const fakeOnlySummary = await fakeOnlyHandle.done;
    const fakeOnlyDetail = engine.getRun(fakeOnlyHandle.runId)!;
    expect(fakeOnlySummary.economics?.cacheHitRatePct).toBe(0);
    expect(fakeOnlySummary.economics?.cacheSavingsPct).toBe(0);
    expect(fakeOnlySummary.economics?.totalCacheReadTokens).toBe(12600);
    expect(fakeOnlyDetail.evaluation?.metrics["cache.hitRatePct"]).toBe(0);
    expect(
      fakeOnlyDetail.evaluation?.ruleResults.find((r) => r.ruleId === "r-hit")
        ?.status,
    ).toBe("fail");
    expect(
      fakeOnlyDetail.evaluation?.ruleResults.find(
        (r) => r.ruleId === "r-speedup",
      )?.status,
    ).toBe("warn");
    // Missing warn metric earns 0 pts (not 60% partial credit), so 0/2 passed -> 0/100
    expect(fakeOnlyDetail.evaluation?.customScore).toBe(0);

    // Observed (non-missing) warn rule below target still earns 60% partial credit
    const observedWarnTs = engine.createTestSet(
      TestSetCreateInputSchema.parse({
        name: "observed-warn-partial-credit",
        title: "Observed Warn Partial Credit",
        definition: {
          defaults: {
            protocols: ["openai-chat"],
            drivers: ["raw"],
            concurrency: 1,
            flakeRetries: 0,
            caseTimeoutMs: 10_000,
          },
          probes: [
            {
              id: "prompt-cache",
              suite: "usage",
              includeRules: ["LC-USAGE-002"],
              required: false,
              weight: 100,
            },
          ],
          standard: {
            rules: [
              {
                id: "r-hit-warn",
                field: "cache.hitRatePct",
                op: ">=",
                target: 99,
                severity: "warn",
                missingPolicy: "warn",
                weight: 100,
              },
            ],
          },
        },
      }),
    );
    const obsWarnHandle = await engine.startRun(
      RunRequestSchema.parse({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "sk-test",
        models: ["genuine"],
        testSetName: observedWarnTs.name,
      }),
    );
    await obsWarnHandle.done;
    const obsWarnDetail = engine.getRun(obsWarnHandle.runId)!;
    expect(obsWarnDetail.evaluation?.ruleResults[0]?.status).toBe("warn");
    expect(obsWarnDetail.evaluation?.ruleResults[0]?.observedValue).toBe(63.6);
    expect(obsWarnDetail.evaluation?.customScore).toBe(60);
  } finally {
    await engine.dispose();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TestSet caseTimeoutMs propagates to built-in streaming probe and classifies active mid-stream timeout accurately", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llmcheck-stream-timeout-"));

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/v1/chat/completions") {
        return new Response("Not found", { status: 404 });
      }
      const enc = new TextEncoder();
      let timer: ReturnType<typeof setInterval> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let i = 0;
          const sendChunk = () => {
            i += 1;
            const frame = `data: ${JSON.stringify({
              id: "chatcmpl_slow_think",
              object: "chat.completion.chunk",
              model: "slow-thinker",
              choices: [
                {
                  index: 0,
                  delta: { reasoning_content: `step ${i} ` },
                  finish_reason: null,
                },
              ],
            })}\n\n`;
            try {
              controller.enqueue(enc.encode(frame));
            } catch {
              if (timer) clearInterval(timer);
            }
          };
          sendChunk();
          timer = setInterval(sendChunk, 120);
        },
        cancel() {
          if (timer) clearInterval(timer);
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });

  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
  });

  try {
    const ts = engine.createTestSet(
      TestSetCreateInputSchema.parse({
        name: "short-stream-timeout",
        title: "Short Stream Timeout",
        definition: {
          defaults: {
            protocols: ["openai-chat"],
            drivers: ["raw"],
            concurrency: 1,
            flakeRetries: 0,
            caseTimeoutMs: 700,
          },
          probes: [
            {
              id: "sse-stream",
              suite: "protocol",
              includeRules: ["LC-STREAM-002"],
              required: true,
              weight: 100,
            },
          ],
          standard: { rules: [] },
        },
      }),
    );

    const started = performance.now();
    const handle = await engine.startRun(
      RunRequestSchema.parse({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "sk-test",
        models: ["slow-thinker"],
        testSetName: ts.name,
      }),
    );
    await handle.done;
    const elapsedMs = performance.now() - started;
    const detail = engine.getRun(handle.runId)!;
    const streamCase = detail.cases[0]!;

    // Propagated 700ms timeout must abort far sooner than the old hardcoded 45s
    expect(elapsedMs).toBeLessThan(4000);
    expect(streamCase.status).toBe("error");
    expect(streamCase.diagnostics[0]?.stage).toBe("stream_mid_body");
    expect(streamCase.diagnostics[0]?.category).toBe("CLIENT_BUDGET_OR_ABORT");
    expect(streamCase.diagnostics[0]?.owner).toBe("client_config");
    expect(streamCase.waterfall).toBeDefined();
    expect(streamCase.maxItlMs).toBeDefined();
    expect(detail.evaluation?.metrics["stream.maxItlMs"]).toBe(
      streamCase.maxItlMs,
    );
  } finally {
    await engine.dispose();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-request prompt_cache Turn-2 mid-stream timeout diagnoses Turn-2 wire rather than completed Turn-1 wire", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llmcheck-multireq-timeout-"));
  let reqNum = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/v1/chat/completions") {
        return new Response("Not found", { status: 404 });
      }
      reqNum += 1;
      if (reqNum === 1) {
        const sse = [
          `data: ${JSON.stringify({ id: "t1", object: "chat.completion.chunk", model: "multi-timeout", choices: [{ index: 0, delta: { content: "S9" }, finish_reason: null }] })}`,
          `data: ${JSON.stringify({ id: "t1", object: "chat.completion.chunk", model: "multi-timeout", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
          `data: ${JSON.stringify({ id: "t1", object: "chat.completion.chunk", model: "multi-timeout", choices: [], usage: { prompt_tokens: 4400, completion_tokens: 2, total_tokens: 4402 } })}`,
          "data: [DONE]",
        ].join("\n\n");
        return new Response(`${sse}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      const enc = new TextEncoder();
      let timer: ReturnType<typeof setInterval> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const tick = () => {
            try {
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({ id: "t2", object: "chat.completion.chunk", model: "multi-timeout", choices: [{ index: 0, delta: { reasoning_content: "thinking " }, finish_reason: null }] })}\n\n`,
                ),
              );
            } catch {
              if (timer) clearInterval(timer);
            }
          };
          tick();
          timer = setInterval(tick, 120);
        },
        cancel() {
          if (timer) clearInterval(timer);
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });

  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
  });

  try {
    const ts = engine.createTestSet(
      TestSetCreateInputSchema.parse({
        name: "multireq-timeout-bar",
        title: "Multi-Req Timeout Bar",
        definition: {
          defaults: {
            protocols: ["openai-chat"],
            drivers: ["raw"],
            concurrency: 1,
            flakeRetries: 0,
            caseTimeoutMs: 700,
          },
          probes: [
            {
              id: "prompt-cache",
              suite: "usage",
              includeRules: ["LC-USAGE-002"],
              required: true,
              weight: 100,
            },
          ],
          standard: { rules: [] },
        },
      }),
    );

    const handle = await engine.startRun(
      RunRequestSchema.parse({
        baseUrl: `http://127.0.0.1:${server.port}`,
        apiKey: "sk-test",
        models: ["multi-timeout"],
        testSetName: ts.name,
      }),
    );
    await handle.done;
    const detail = engine.getRun(handle.runId)!;
    const c = detail.cases[0]!;
    expect(c.status).toBe("error");
    expect(c.diagnostics[0]?.stage).toBe("stream_mid_body");
    expect(c.diagnostics[0]?.category).toBe("CLIENT_BUDGET_OR_ABORT");
    expect(c.diagnostics[0]?.owner).toBe("client_config");
    expect(c.wireIds.length).toBeGreaterThanOrEqual(2);
    expect(c.diagnostics[0]?.linkedWireId).toBe(
      c.wireIds[c.wireIds.length - 1],
    );
  } finally {
    await engine.dispose();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

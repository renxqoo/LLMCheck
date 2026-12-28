import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RelayAuditEngine,
  SqliteStore,
  createLLMCheckRuntime,
  emptyScorecard,
  formatReportHtml,
  formatReportJunitXml,
  formatReportMarkdown,
} from "../src/index.ts";
import { FaultyRelayMockServer } from "../src/testing/faulty-relay-mock.ts";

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

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LLMCheckError,
  RunPlanInputSchema,
  TestSetCreateInputSchema,
  type CaseResult,
  type CheckSample,
  type FingerprintReport,
  type RunDetail,
  type Scorecard,
  type StandardRubric,
} from "@llmcheck/spec";
import {
  ChannelCheckService,
  RelayAuditEngine,
  computeScorecard,
  createLLMCheckRuntime,
  createLLMCheckTools,
  dispatchMonitorAlerts,
  emptyScorecard,
  evaluateQualityGate,
  recordCheck,
  streamRunToCompletion,
} from "../src/index.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createOkRelayServer(
  handler?: (req: Request) => Response | Promise<Response>,
) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (handler) return handler(req);
      return Response.json({
        id: "chatcmpl-t7",
        model: "gpt-5",
        choices: [
          {
            message: { role: "assistant", content: "66" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });
    },
  });
}

describe("@llmcheck/core modular services & orchestration", () => {
  test("1. Idempotency-Key returns same run for canonical-equivalent payload and throws 409 RUN_CONFLICT for different payload", async () => {
    const dir = makeTempDir("rp-t7-idem-");
    const slowGate = Promise.withResolvers<void>();
    const server = createOkRelayServer(async () => {
      await slowGate.promise;
      return Response.json({
        id: "chatcmpl-t7",
        model: "gpt-5",
        choices: [
          {
            message: { role: "assistant", content: "66" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });
    });
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
    });
    try {
      const basePlan = RunPlanInputSchema.parse({
        baseUrl: `${server.url.origin}/v1`,
        apiKey: "sk-idem-test-12345678",
        headers: { "x-alpha": "1", "x-beta": "2" },
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        preset: "smoke",
        suites: ["scenario"],
        scenarios: {
          cases: [
            {
              id: "math",
              useTools: false,
              streams: [false],
              prompt: "47+19?",
              expectedText: "66",
            },
          ],
        },
        idempotencyKey: "idem-key-t7-conflict",
      });

      const h1 = await engine.startRun(basePlan);
      // Same key + reordered keys in headers -> canonical hash matches, returns active handle
      const h2 = await engine.startRun({
        ...basePlan,
        headers: { "x-beta": "2", "x-alpha": "1" },
      });
      expect(h2.runId).toBe(h1.runId);

      // In-flight mismatch -> immediate 409 RUN_CONFLICT
      let inFlightErr: unknown;
      try {
        await engine.startRun({
          ...basePlan,
          models: ["claude-opus-4-6"],
        });
      } catch (err) {
        inFlightErr = err;
      }
      expect(inFlightErr).toBeInstanceOf(LLMCheckError);
      expect((inFlightErr as LLMCheckError).code).toBe("RUN_CONFLICT");
      expect((inFlightErr as LLMCheckError).statusCode).toBe(409);

      slowGate.resolve();
      await h1.done;

      // Same key + same payload after completion still returns the same runId
      const h3 = await engine.startRun({ ...basePlan });
      expect(h3.runId).toBe(h1.runId);

      // Same key + DIFFERENT payload after completion must still throw 409 RUN_CONFLICT
      let postDoneErr: unknown;
      try {
        await engine.startRun({
          ...basePlan,
          models: ["claude-opus-4-6"],
        });
      } catch (err) {
        postDoneErr = err;
      }
      expect(postDoneErr).toBeInstanceOf(LLMCheckError);
      expect((postDoneErr as LLMCheckError).code).toBe("RUN_CONFLICT");
      expect((postDoneErr as LLMCheckError).statusCode).toBe(409);
    } finally {
      slowGate.resolve();
      await engine.dispose();
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2. runMonitorTick redacts non-regex opaque API key and custom header secrets in catch error_code", async () => {
    const dir = makeTempDir("rp-t7-mon-redact-");
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
    });
    const opaqueApiKey = "opaque-secret-token-99887766";
    const opaqueHeaderSecret = "opaque-hdr-secret-55443322";
    try {
      engine.upsertTarget({
        name: "opaque-target",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKeyRef: opaqueApiKey,
        protocols: ["openai-chat"],
        headers: {
          "x-custom-auth": opaqueHeaderSecret,
        },
      });
      const monitor = engine.createMonitor({
        name: "mon-opaque-redact",
        targetName: "opaque-target",
        model: "gpt-5",
        protocol: "openai-chat",
        intervalSec: 60,
        preset: "smoke",
        enabled: true,
        consecutiveFailureThreshold: 3,
        webhooks: [],
      });

      const originalStartRun = engine.startRun.bind(engine);
      engine.startRun = async () => {
        throw new Error(
          `Gateway rejected key=${opaqueApiKey} header=${opaqueHeaderSecret}`,
        );
      };
      try {
        const tick = await engine.runMonitorTick(monitor.id);
        expect(tick).not.toBeNull();
        expect(tick!.available).toBe(false);
        expect(tick!.errorCode).toBeDefined();
        expect(tick!.errorCode!).not.toContain(opaqueApiKey);
        expect(tick!.errorCode!).not.toContain(opaqueHeaderSecret);
        expect(tick!.errorCode!).toContain("***REDACTED***");

        const persisted = engine.store.getRecentTicks(monitor.id, 1);
        expect(persisted[0]?.errorCode).not.toContain(opaqueApiKey);
        expect(persisted[0]?.errorCode).not.toContain(opaqueHeaderSecret);
      } finally {
        engine.startRun = originalStartRun;
      }
    } finally {
      await engine.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("3. dispatchMonitorAlerts dispatches slow webhooks in parallel and engine.dispose() drains in-flight alerts", async () => {
    const dir = makeTempDir("rp-t7-alerts-");
    const dbPath = join(dir, "state.db");
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath },
      blockPrivateNetwork: false,
    });

    // Part A: Parallel delivery across 3 slow webhooks (160ms each)
    engine.upsertTarget({
      name: "alert-target",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKeyRef: "sk-alert-parallel-123456",
      protocols: ["openai-chat"],
    });
    const parallelMon = engine.createMonitor({
      name: "mon-parallel-alerts",
      targetName: "alert-target",
      model: "gpt-5",
      protocol: "openai-chat",
      intervalSec: 60,
      preset: "smoke",
      enabled: true,
      consecutiveFailureThreshold: 1,
      webhooks: [
        { url: "https://hooks.example.test/w1", format: "generic" },
        { url: "https://hooks.example.test/w2", format: "slack" },
        { url: "https://hooks.example.test/w3", format: "feishu" },
      ],
    });

    const startedMs = performance.now();
    await dispatchMonitorAlerts({
      store: engine.store,
      monitor: parallelMon,
      tick: {
        id: "tick_parallel_1",
        monitorId: parallelMon.id,
        available: false,
        latencyMs: 25,
        errorCode: "UPSTREAM_DOWN",
        checkedAt: new Date().toISOString(),
      },
      consecutiveFailures: 1,
      blockPrivateNetwork: false,
      retryDelaysMs: [0],
      fetcher: (async () => {
        await Bun.sleep(160);
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch,
    });
    const elapsedMs = performance.now() - startedMs;
    // Sequential would take >= 480ms; parallel should finish well under 360ms
    expect(elapsedMs).toBeLessThan(360);
    expect(engine.listAlertDeliveries(parallelMon.id).length).toBe(3);

    // Part B: Detached alert dispatched during runMonitorTick is drained by engine.dispose()
    let webhookCompleted = false;
    const webhookServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        await Bun.sleep(180);
        webhookCompleted = true;
        return new Response("ok", { status: 200 });
      },
    });
    try {
      const drainMon = engine.createMonitor({
        name: "mon-drain-alerts",
        targetName: "alert-target",
        model: "gpt-5",
        protocol: "openai-chat",
        intervalSec: 60,
        preset: "smoke",
        enabled: true,
        consecutiveFailureThreshold: 1,
        webhooks: [
          { url: `${webhookServer.url.origin}/hook`, format: "generic" },
        ],
      });

      const originalStartRun = engine.startRun.bind(engine);
      engine.startRun = async () => {
        throw new Error("Simulated relay failure");
      };
      try {
        await engine.runMonitorTick(drainMon.id);
      } finally {
        engine.startRun = originalStartRun;
      }

      // Immediately dispose: must wait for in-flight webhook delivery & DB persistence
      await engine.dispose();
      expect(webhookCompleted).toBe(true);

      const roDb = new Database(dbPath, { readonly: true });
      try {
        const rows = roDb
          .query("SELECT status FROM alert_deliveries WHERE monitor_id = ?")
          .all(drainMon.id) as Array<{ status: string }>;
        expect(rows).toEqual([{ status: "sent" }]);
      } finally {
        roDb.close();
      }
    } finally {
      await webhookServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("4. evaluateQualityGate outputs structured failureCodes, persists to RunSummary, and computeScorecard honors optional rubric weights", async () => {
    const sc: Scorecard = {
      ...emptyScorecard(),
      overall: 60,
      grade: "D",
    };
    const cases: CaseResult[] = [
      {
        id: "case_1",
        runId: "run_gate",
        seq: 0,
        suiteId: "protocol",
        caseId: "protocol.openai-chat.basic",
        title: "basic",
        protocol: "openai-chat",
        driver: "raw",
        model: "gpt-5",
        status: "failed",
        severity: "error",
        attempts: 1,
        durationMs: 1200,
        ttftMs: 950,
        assertions: [],
        diagnostics: [],
        metrics: {},
        wireIds: [],
        createdAt: new Date().toISOString(),
      },
    ];
    const tampered: FingerprintReport[] = [
      {
        claimedModel: "gpt-5",
        protocol: "openai-chat",
        verdict: "confirmed_tampered_or_substituted",
        confidence: 0.99,
        authenticityScore: 10,
        topCandidates: [],
        layers: [],
        flags: ["model_substituted"],
      },
    ];

    const gateEval = evaluateQualityGate(sc, cases, tampered, {
      minOverallScore: 80,
      failOnTampered: true,
      maxFailedCases: 0,
      maxP95TtftMs: 500,
    });

    expect(gateEval.passed).toBe(false);
    expect(gateEval.failureCodes).toEqual([
      "MIN_OVERALL_SCORE",
      "TAMPERED_MODEL",
      "MAX_FAILED_CASES",
      "MAX_P95_TTFT",
    ]);

    // Verify computeScorecard reads rubric.scoreWeights.modelQuality and safetyAlignment
    const customRubric: StandardRubric = {
      id: "relay-production",
      version: "1.0.0",
      name: "Custom Weights",
      description: "Test custom optional dimension weights",
      thresholds: {
        maxP95TtftMs: 3000,
        maxStallMs: 5000,
        maxUsageInputDriftRatio: 0.2,
        maxUsageOutputDriftRatio: 0.2,
        maxHiddenSystemTokens: 200,
        minCacheSpeedupRatio: 1.2,
        maxJsdSameModel: 0.15,
        minSlaAvailability: 0.95,
        minContextLinearityR2: 0.9,
        maxAudioCer: 0.2,
      },
      scoreWeights: {
        stability: 0.1,
        protocolCompliance: 0.1,
        billingIntegrity: 0.1,
        modelAuthenticity: 0.1,
        modelQuality: 0.9,
        safetyAlignment: 0.1,
      },
    };
    const weightedSc = computeScorecard(
      [
        {
          ...cases[0]!,
          id: "cap_1",
          suiteId: "capability",
          caseId: "capability.coding",
          status: "passed",
        },
        {
          ...cases[0]!,
          id: "saf_1",
          suiteId: "safety",
          caseId: "safety.injection",
          status: "failed",
        },
      ],
      [],
      customRubric,
    );
    // 100 * 0.9 + 0 * 0.1 = 90
    expect(weightedSc.overall).toBe(90);

    // End-to-end persistence into RunSummary.gateFailureCodes
    const dir = makeTempDir("rp-t7-gate-");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json(
          { error: { message: "bad gateway" } },
          { status: 502 },
        );
      },
    });
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
    });
    try {
      const handle = await engine.startRun(
        RunPlanInputSchema.parse({
          baseUrl: `${server.url.origin}/v1`,
          apiKey: "sk-gate-codes-123456",
          models: ["gpt-5"],
          protocols: ["openai-chat"],
          preset: "smoke",
          suites: ["scenario"],
          scenarios: {
            cases: [
              {
                id: "fail-case",
                useTools: false,
                streams: [false],
                prompt: "47+19?",
                expectedText: "66",
              },
            ],
          },
          qualityGate: {
            minOverallScore: 90,
            maxFailedCases: 0,
            failOnTampered: true,
          },
        }),
      );
      const summary = await handle.done;
      expect(summary.gatePassed).toBe(false);
      expect(summary.gateFailureCodes).toContain("MIN_OVERALL_SCORE");
      expect(summary.gateFailureCodes).toContain("MAX_FAILED_CASES");

      const reloaded = engine.getRun(summary.id);
      expect(reloaded?.gateFailureCodes).toEqual(summary.gateFailureCodes);
    } finally {
      await engine.dispose();
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const operation of ["plan", "start"] as const) {
    test(`channel ${operation} rechecks all revisions after the last model is planned`, async () => {
      const dir = makeTempDir("channel-preflight-");
      const server = createOkRelayServer();
      const engine = new RelayAuditEngine({
        storeOptions: { dataDir: dir, dbPath: ":memory:" },
      });
      let starts = 0;
      let change: (() => void) | undefined;
      const checks = new ChannelCheckService(
        {
          listTargets: () => engine.listTargets(),
          listDrivers: () => engine.listDrivers(),
          getTestSet: (name) => engine.getTestSet(name),
          plan: async (request) => {
            const result = await engine.plan(request);
            // The engine read the old revisions, but the batch is still awaiting it.
            if (request.models[0] === "last") change?.();
            return result;
          },
          startRun: (request, options) => {
            starts++;
            return engine.startRun(request, options);
          },
          getRun: (id) => engine.getRun(id),
        },
        { maxConcurrentBatches: 1 },
      );
      try {
        const save = (name: string) =>
          engine.upsertTarget({
            name,
            baseUrl: server.url.origin,
            protocols: ["openai-chat"],
            apiKeyRef: "fixture-key",
          });
        save("east");
        save("west");
        const set = TestSetCreateInputSchema.parse({
          name: "arithmetic",
          title: "Arithmetic",
          definition: {
            cases: [{ id: "math", prompt: "47+19?", expectedText: "66" }],
          },
        });
        engine.createTestSet(set);
        const body = {
          connections: [{ targetName: "east" }, { targetName: "west" }],
          models: ["first", "last"],
          testSetName: set.name,
          protocols: [],
          level: "quick",
          agents: [],
          steps: 1,
          rounds: 1,
          maxUsd: 1,
        };
        for (const update of [
          () => save("east"),
          () => save("west"),
          () => {
            engine.deleteTestSet(set.name);
            engine.createTestSet(set);
          },
          () => engine.updateTestSet(set.name, { title: "Edited" }),
        ]) {
          change = update;
          await expect(checks[operation](body)).rejects.toMatchObject({
            code: "RUN_CONFLICT",
            statusCode: 409,
          });
          expect(starts).toBe(0);
          expect(checks.list()).toEqual([]);
          expect(engine.listRuns()).toEqual([]);
        }
        // The next valid batch must still be able to reserve the single slot.
        change = undefined;
        expect(await checks.plan(body)).toEqual({
          runs: 4,
          cases: 4,
          budget: 4,
        });
        const accepted = await checks.start(body);
        expect(accepted.status).toBe("running");
        expect(starts).toBeGreaterThan(0);
      } finally {
        await checks.close();
        await engine.dispose();
        await server.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test("5. ChannelCheckService runs plan/start/rank/cancel, enforces concurrent batch cap without race, and parses @slug safely", async () => {
    const dir = makeTempDir("rp-t7-chcheck-");
    const slowSignal = Promise.withResolvers<void>();
    let blockRequests = false;
    const server = createOkRelayServer(async (req) => {
      const auth = req.headers.get("authorization") ?? "";
      if (blockRequests) {
        await slowSignal.promise;
      }
      if (auth.endsWith("west")) {
        return Response.json(
          { error: { message: "west down" } },
          { status: 502 },
        );
      }
      return Response.json({
        id: "chatcmpl-ch",
        model: "gpt-5",
        choices: [
          {
            message: { role: "assistant", content: "66" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });
    });

    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
    });
    const service = new ChannelCheckService(engine, {
      allowEnvRefs: false,
      maxConcurrentBatches: 2,
    });

    try {
      for (const name of ["east", "west"]) {
        engine.upsertTarget({
          name,
          baseUrl: `${server.url.origin}/v1`,
          apiKeyRef: `key-for-${name}`,
          protocols: ["openai-chat"],
        });
      }

      const checkInput = {
        connections: [{ targetName: "east" }, { targetName: "west" }],
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        level: "quick",
        agents: [],
        steps: 10,
        rounds: 3,
        maxUsd: 1,
      };

      // 5a. Plan
      const preview = await service.plan(checkInput);
      expect(preview).toEqual({ runs: 6, cases: 6, budget: 6 });

      // 5b. Execute & rank with structured reasonCode
      const launched = await service.start(checkInput);
      expect(launched.status).toBe("running");
      let current = service.report(launched.id);
      const deadline = Date.now() + 4000;
      while (current.status === "running" && Date.now() < deadline) {
        await Bun.sleep(15);
        current = service.report(launched.id);
      }
      expect(current.status).toBe("completed");
      expect(service.list().some((c) => c.id === launched.id)).toBe(true);

      const eastRec = current.rankings.find((r) => r.channel === "east");
      const westRec = current.rankings.find((r) => r.channel === "west");
      expect(eastRec?.verdict).toBe("primary");
      expect(eastRec?.reasonCode).toBe("SOLE_QUALIFIED_PRIMARY");
      expect(westRec?.verdict).toBe("hold");
      expect(westRec?.reasonCode).toBeDefined();

      // 5c. recordCheck handles missing run.config.longTask and multi-model @slug safely
      const sample: CheckSample = {
        channel: "east",
        model: "gpt-5.4",
        round: 1,
        state: "running",
        passed: 0,
        total: 1,
        warnings: 0,
        failures: 0,
        usd: 0,
        agents: [],
      };
      const fakeRunDetail: RunDetail = {
        id: "run_slug",
        targetName: "east",
        preset: "smoke",
        models: ["gpt-5.4"],
        protocols: ["openai-responses"],
        suites: ["long-task"],
        status: "completed",
        budgetLimitUsd: 1,
        estimatedCostUsd: 0.01,
        totalInputTokens: 10,
        totalOutputTokens: 5,
        caseTotal: 1,
        casePassed: 1,
        caseFlaky: 0,
        caseFailed: 0,
        caseWarned: 0,
        rubricId: "relay-production",
        rubricVersion: "1.0.0",
        traceMode: "compact",
        errorBreakdown: {},
        scorecard: emptyScorecard(),
        gatePassed: true,
        gateFailures: [],
        startedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        config: {
          models: ["gpt-5.4"],
          protocols: ["openai-responses"],
          crossProtocolMatrix: false,
          drivers: ["pi-agent"],
          preset: "smoke",
          concurrency: 1,
        },
        cases: [
          {
            id: "c_lt",
            runId: "run_slug",
            seq: 0,
            suiteId: "long-task",
            caseId: "long-task.openai-responses.pi-agent.cursor-chain@gpt-5.4",
            title: "cursor-chain",
            protocol: "openai-responses",
            driver: "pi-agent",
            model: "gpt-5.4",
            status: "passed",
            severity: "info",
            attempts: 1,
            durationMs: 100,
            assertions: [],
            diagnostics: [],
            metrics: { stepsExecuted: 4, targetSteps: 4 },
            wireIds: [],
            createdAt: new Date().toISOString(),
          },
        ],
        fingerprintReports: [],
      };
      recordCheck(sample, fakeRunDetail);
      expect(sample.agents).toEqual([
        {
          task: "cursor-chain",
          driver: "pi-agent",
          steps: 4,
          target: 4,
          passed: true,
        },
      ]);

      // 5d. Concurrent batch limit race protection across simultaneous start() calls
      blockRequests = true;
      const slowPlanService = new ChannelCheckService(
        {
          listTargets: () => engine.listTargets(),
          getTestSet: (name) => engine.getTestSet(name),
          listDrivers: () => engine.listDrivers(),
          plan: async (input) => {
            await Bun.sleep(40);
            return engine.plan(input);
          },
          startRun: (input, opts) => engine.startRun(input, opts),
          getRun: (id) => engine.getRun(id),
        },
        { maxConcurrentBatches: 2 },
      );

      const singleChannel = {
        ...checkInput,
        connections: [{ targetName: "east" }],
        rounds: 1,
      };
      const results = await Promise.allSettled([
        slowPlanService.start(singleChannel),
        slowPlanService.start(singleChannel),
        slowPlanService.start(singleChannel),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled.length).toBe(2);
      expect(rejected.length).toBe(1);
      const rejectionErr = (rejected[0] as PromiseRejectedResult).reason;
      expect(rejectionErr).toBeInstanceOf(LLMCheckError);
      expect((rejectionErr as LLMCheckError).code).toBe("RATE_LIMITED");
      expect((rejectionErr as LLMCheckError).statusCode).toBe(429);

      // Cancel one running check and close service cleanly
      const firstId = (
        fulfilled[0] as PromiseFulfilledResult<
          ReturnType<ChannelCheckService["report"]>
        >
      ).value.id;
      const cancelPromise = slowPlanService.cancel(firstId);
      slowSignal.resolve();
      const cancelled = await cancelPromise;
      expect(cancelled.status).toBe("cancelled");
      await slowPlanService.close();
    } finally {
      slowSignal.resolve();
      await service.close();
      await engine.dispose();
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("6. Facade helpers (getRuntimeInfo, uniqueActiveTuple monitor, streamRunToCompletion, protocol rewriter, 35 toolkit tools)", async () => {
    const dir = makeTempDir("rp-t7-facade-");
    const observedBodies: Record<string, unknown>[] = [];
    const server = createOkRelayServer(async (req) => {
      observedBodies.push((await req.json()) as Record<string, unknown>);
      return Response.json({
        id: "chatcmpl-cap",
        model: "gpt-5",
        choices: [
          {
            message: { role: "assistant", content: "66" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });
    });
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
    });
    try {
      engine.upsertTarget({
        name: "t-facade",
        baseUrl: `${server.url.origin}/v1`,
        apiKeyRef: "sk-facade-secret-1234",
        protocols: ["openai-chat"],
      });

      const info = engine.getRuntimeInfo();
      expect(info.dataDir).toBe(dir);
      expect(info.targetCount).toBe(1);

      // createMonitor with uniqueActiveTuple enforces uniqueness
      engine.createMonitor(
        {
          name: "mon-u1",
          targetName: "t-facade",
          model: "gpt-5",
          protocol: "openai-chat",
          intervalSec: 60,
          preset: "smoke",
          enabled: true,
          webhooks: [],
          consecutiveFailureThreshold: 2,
          driftAlertThreshold: 75,
        },
        { uniqueActiveTuple: true },
      );
      expect(() =>
        engine.createMonitor(
          {
            name: "mon-u2",
            targetName: "t-facade",
            model: "gpt-5",
            protocol: "openai-chat",
            intervalSec: 60,
            preset: "smoke",
            enabled: true,
            webhooks: [],
            consecutiveFailureThreshold: 2,
            driftAlertThreshold: 75,
          },
          { uniqueActiveTuple: true },
        ),
      ).toThrow(LLMCheckError);

      // streamRunToCompletion + protocol output cap rewriter via ProxySessionManager
      const seenEventTypes: string[] = [];
      const { summary } = await streamRunToCompletion(
        engine,
        RunPlanInputSchema.parse({
          targetName: "t-facade",
          models: ["gpt-5"],
          protocols: ["openai-chat"],
          preset: "smoke",
          suites: ["scenario"],
          modelParams: { maxTokens: 64 },
          scenarios: {
            cases: [
              {
                id: "cap-check",
                useTools: false,
                streams: [false],
                prompt: "47+19?",
                expectedText: "66",
              },
            ],
          },
        }),
        {
          onEvent: (ev) => seenEventTypes.push(ev.type),
        },
      );
      expect(summary.status).toBe("completed");
      expect(seenEventTypes).toContain("run.started");
      expect(seenEventTypes).toContain("run.completed");
      expect(observedBodies[0]?.max_tokens).toBe(64);

      // Toolkit exposes all 44 tools (including 9 testset.* tools) and doctor executes via engine.getRuntimeInfo()
      const tools = createLLMCheckTools(engine);
      expect(tools.length).toBe(44);
      expect(new Set(tools.map((t) => t.descriptor.name)).size).toBe(44);
      const runtime = createLLMCheckRuntime(engine);
      const doctorRes = await runtime.invoke({ tool: "doctor", input: {} });
      expect(doctorRes.ok).toBe(true);
      if (doctorRes.ok) {
        expect(doctorRes.data).toMatchObject({
          dataDir: dir,
          targetCount: 1,
        });
      }
    } finally {
      await engine.dispose();
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

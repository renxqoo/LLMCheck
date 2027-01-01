import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DriverRegistry } from "@llmcheck/drivers";
import { FingerprintProfileRegistry } from "@llmcheck/fingerprint";
import {
  LLMCheckError,
  RunPlanInputSchema,
  type FingerprintReport,
  type RunEvent,
  type RunSummary,
} from "@llmcheck/spec";
import type { SuiteCaseDefinition } from "@llmcheck/suites";
import { WireAuditProxy } from "@llmcheck/wire-proxy";
import { BudgetGuard } from "../src/budget.ts";
import { RunEventChannel } from "../src/event-channel.ts";
import {
  ChannelCheckService,
  ConnectionResolver,
  ProxySessionManager,
  RelayAuditEngine,
  SCHEMA_VERSION,
  SqliteStore,
  dispatchMonitorAlerts,
  emptyScorecard,
  getSchemaVersion,
  migrateSqliteDatabase,
  streamRunToCompletion,
  type RunHandle,
} from "../src/index.ts";
import { HTML_REPORT_VIEWER_SCRIPT } from "../src/reporting/html/viewer-script.ts";
import { executeSingleCase } from "../src/services/case-runner.ts";
import { collectConnectionSecrets } from "../src/services/connection-resolver.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("@llmcheck/core security, redaction & service regressions", () => {
  test.each([
    [
      "opaque-b1-secret-99887766",
      "opaque-url-pass-55443322",
      "opaque-qtok-11223344",
    ],
    ["tenant+token.48/3==", "pass@word:with/slash", "q+value&extra=1"],
    ["literal.[x]$*?", "escaped%value", "opaque#part?key"],
  ] as const)(
    "B1: fingerprint evidence, case errors, detector and ephemeral route redact %s",
    verifyRedaction,
  );

  async function verifyRedaction(
    opaqueKey: string,
    opaqueUrlPass: string,
    opaqueQuerySecret: string,
  ) {
    const dir = makeTempDir("rp-t7b-b1-");

    const leakingServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json(
          {
            error: {
              message: `Upstream auth failed for ${opaqueKey}`,
            },
          },
          { status: 401 },
        );
      },
    });

    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
    });

    try {
      // B1a. executeSingleCase redacts outcome.fingerprintReport before onFingerprintReport
      // and redacts CaseResult on catch path.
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
          baseUrl: `${leakingServer.url.origin}/v1`,
          apiKey: opaqueKey,
          models: ["gpt-5"],
          protocols: ["openai-chat"],
          preset: "smoke",
          suites: ["protocol"],
        });
        const conn = {
          targetId: null,
          targetName: "b1-test",
          baseUrl: `${leakingServer.url.origin}/v1`,
          apiKey: opaqueKey,
          headers: {},
          queryParams: {},
          authOverrides: {},
        };
        const knownSecrets = collectConnectionSecrets(conn);
        const channel = new RunEventChannel(() => []);
        const abortController = new AbortController();
        const budgetGuard = new BudgetGuard(
          { maxUsd: 1, maxTokens: 100_000, timeoutMs: 30_000 },
          abortController,
          () => undefined,
        );
        const reportedFingerprints: FingerprintReport[] = [];

        const fpDef: SuiteCaseDefinition = {
          suiteId: "fingerprint",
          caseId: "fingerprint.test.leak",
          title: "Fingerprint leak check",
          protocol: "openai-chat",
          driver: "raw",
          model: "gpt-5",
          estimatedTokens: 100,
          run: async () => ({
            status: "passed",
            assertions: [
              {
                id: "a1",
                name: "ok",
                passed: true,
                severity: "info",
                message: "ok",
              },
            ],
            fingerprintReport: {
              claimedModel: "gpt-5",
              protocol: "openai-chat",
              verdict: "likely_genuine",
              confidence: 0.9,
              authenticityScore: 95,
              topCandidates: [],
              layers: [
                {
                  layer: "L1_crypto_signature",
                  status: "pass",
                  score: 95,
                  weight: 1,
                  confidence: 0.9,
                  wireIds: [],
                  summary: `Echoed secret ${opaqueKey} in summary`,
                  details: { raw: `nested ${opaqueKey}` },
                },
              ],
              flags: [`flag:${opaqueKey}`],
            },
          }),
        };

        await executeSingleCase({
          runId: "run_b1_fp",
          seq: 0,
          def: fpDef,
          input: plan,
          conn,
          knownSecrets,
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
          onFingerprintReport: (r) => reportedFingerprints.push(r),
        });

        expect(reportedFingerprints.length).toBe(1);
        const serializedFp = JSON.stringify(reportedFingerprints[0]);
        expect(serializedFp).not.toContain(opaqueKey);
        expect(serializedFp).toContain("***REDACTED***");

        // Catch path in executeSingleCase also scrubs CaseResult
        const throwingDef: SuiteCaseDefinition = {
          suiteId: "scenario",
          caseId: "scenario.test.throw",
          title: "Catch redaction check",
          protocol: "openai-chat",
          driver: "raw",
          model: "gpt-5",
          estimatedTokens: 100,
          run: async () => {
            throw new Error(`Crash mentioning ${opaqueKey}`);
          },
        };
        const catchResult = await executeSingleCase({
          runId: "run_b1_catch",
          seq: 1,
          def: throwingDef,
          input: plan,
          conn,
          knownSecrets,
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
        expect(JSON.stringify(catchResult)).not.toContain(opaqueKey);
        expect(catchResult.error?.message).toContain("***REDACTED***");

        // B1c. ProxySessionManager.withEphemeralRoute redacts escaping Error & LLMCheckError
        let caughtPlain: unknown;
        try {
          await proxySession.withEphemeralRoute(
            {
              runIdPrefix: "det",
              caseId: "test.plain-err",
              protocol: "openai-chat",
              connection: {
                baseUrl: `http://user:${encodeURIComponent(opaqueUrlPass)}@127.0.0.1:${leakingServer.port}/v1?api_key=${encodeURIComponent(opaqueQuerySecret)}`,
                apiKey: opaqueKey,
              },
            },
            async () => {
              throw new Error(
                `Upstream failed key=${opaqueKey} pass=${opaqueUrlPass} q=${opaqueQuerySecret}`,
              );
            },
          );
        } catch (err) {
          caughtPlain = err;
        }
        expect(caughtPlain).toBeInstanceOf(Error);
        const plainMsg = (caughtPlain as Error).message;
        expect(plainMsg).not.toContain(opaqueKey);
        expect(plainMsg).not.toContain(opaqueUrlPass);
        expect(plainMsg).not.toContain(opaqueQuerySecret);
        expect(plainMsg).toContain("***REDACTED***");

        let caughtRelayErr: unknown;
        try {
          await proxySession.withEphemeralRoute(
            {
              runIdPrefix: "det",
              caseId: "test.relay-err",
              protocol: "openai-chat",
              connection: {
                baseUrl: `${leakingServer.url.origin}/v1`,
                apiKey: opaqueKey,
              },
            },
            async () => {
              throw new LLMCheckError(
                "UPSTREAM_ERROR",
                `Bad auth ${opaqueKey}`,
                {
                  details: {
                    body: `leaked ${opaqueKey}`,
                    nested: { token: opaqueKey },
                  },
                },
              );
            },
          );
        } catch (err) {
          caughtRelayErr = err;
        }
        expect(caughtRelayErr).toBeInstanceOf(LLMCheckError);
        const rpe = caughtRelayErr as LLMCheckError;
        expect(rpe.code).toBe("UPSTREAM_ERROR");
        expect(rpe.statusCode).toBe(502);
        expect(rpe.message).not.toContain(opaqueKey);
        expect(JSON.stringify(rpe.details)).not.toContain(opaqueKey);
        expect(JSON.stringify(rpe.details)).toContain("***REDACTED***");
      } finally {
        await proxySession.stop();
      }

      // B1b. DetectorService.runDetectorCheck redacts opaque secrets echoed in evidence/response
      const analysis = await engine.runDetectorCheck({
        baseUrl: `${leakingServer.url.origin}/v1`,
        apiKey: opaqueKey,
        protocol: "openai-chat",
        claimedModel: "gpt-5",
      });
      const serializedAnalysis = JSON.stringify(analysis);
      expect(serializedAnalysis).not.toContain(opaqueKey);
      expect(serializedAnalysis).toContain("***REDACTED***");
    } finally {
      await engine.dispose();
      await leakingServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test.each([2, 3, 5])(
    "B2: a fatal insert drains %i workers, finalizes once and isolates idempotency by environment permissions",
    verifyWorkerCleanup,
  );

  async function verifyWorkerCleanup(workers: number) {
    const dir = makeTempDir("rp-t7b-b2-");
    let slowRequestStarted = Promise.withResolvers<void>();
    let slowRequestAborted = false;
    let slowRequestFinished = false;
    let abortedSiblings = 0;
    let requestCounter = 0;

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const idx = ++requestCounter;
        if (idx === 1) {
          // Wait until every sibling has issued its request before the
          // fast request completes and triggers fatal insertCaseResult error.
          await slowRequestStarted.promise;
          return Response.json({
            id: "chatcmpl-fast",
            model: "gpt-5",
            choices: [
              {
                message: { role: "assistant", content: "66" },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 2,
              total_tokens: 12,
            },
          });
        }
        if (idx === workers) slowRequestStarted.resolve();
        await new Promise<void>((resolve) => {
          if (req.signal.aborted) {
            slowRequestAborted = true;
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 4000);
          req.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              slowRequestAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        if (req.signal.aborted) abortedSiblings++;
        // Give the sibling worker a tiny tick before completing response so we verify
        // orchestrator actually awaited sibling completion before finalizing.
        await Bun.sleep(20);
        slowRequestFinished = true;
        return new Response("aborted", { status: 499 });
      },
    });

    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "state.db") },
      maxConcurrentRuns: 1,
    });

    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      // Wait until sibling worker has actually issued request #2 before worker #1 fails insertCaseResult
      const origInsertCase = engine.store.insertCaseResult.bind(engine.store);
      let failOnce = true;
      engine.store.insertCaseResult = (result) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("Simulated fatal SQLite insert failure");
        }
        return origInsertCase(result);
      };

      const plan = RunPlanInputSchema.parse({
        baseUrl: `${server.url.origin}/v1`,
        apiKey: "sk-b2-worker-fatal-123456",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        preset: "smoke",
        suites: ["scenario"],
        concurrency: workers,
        scenarios: {
          cases: [
            {
              id: "fast-case",
              useTools: false,
              streams: [false],
              prompt: "47+19?",
              expectedText: "66",
            },
            ...Array.from({ length: workers - 1 }, (_, i) => ({
              id: "slow-sibling-" + i,
              useTools: false,
              streams: [false],
              prompt: "47+19?",
              expectedText: "66",
            })),
          ],
        },
      });

      const handle = await engine.startRun(plan);
      const events: RunEvent[] = [];
      const drainEvents = (async () => {
        for await (const ev of handle.events) {
          events.push(ev);
        }
      })();

      const summary = await handle.done;
      await drainEvents;

      // Wait briefly to ensure no late orphan activity or unhandled rejections appear
      await Bun.sleep(60);

      expect(summary.status).toBe("failed");
      expect(summary.errorMessage).toContain(
        "Simulated fatal SQLite insert failure",
      );
      expect(slowRequestAborted).toBe(true);
      expect(slowRequestFinished).toBe(true);
      expect(abortedSiblings).toBe(workers - 1);
      expect(unhandledRejections).toEqual([]);
      expect(events.filter((e) => e.type === "run.completed").length).toBe(1);

      // Restore insertCaseResult and verify slot was released & finalizeAndEmit guard works
      engine.store.insertCaseResult = origInsertCase;

      // B2b. finalizeAndEmit single-entry guard: if post-finalizeRun throws, finalizeRun is NOT called twice
      const origFinalizeRun = engine.store.finalizeRun.bind(engine.store);
      const origGetRunDetail = engine.store.getRunDetail.bind(engine.store);
      let finalizeCalls = 0;
      let throwAfterFinalize = true;
      engine.store.finalizeRun = (params) => {
        finalizeCalls += 1;
        return origFinalizeRun(params);
      };
      engine.store.getRunDetail = (runId) => {
        if (finalizeCalls === 1 && throwAfterFinalize) {
          throwAfterFinalize = false;
          throw new Error("Transient read error after finalizeRun");
        }
        return origGetRunDetail(runId);
      };

      const singlePlan = RunPlanInputSchema.parse({
        baseUrl: `${server.url.origin}/v1`,
        apiKey: "sk-b2-finalize-guard-1234",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        preset: "smoke",
        suites: ["scenario"],
        concurrency: 1,
        scenarios: {
          cases: [
            {
              id: "one",
              useTools: false,
              streams: [false],
              prompt: "47+19?",
              expectedText: "66",
            },
          ],
        },
      });
      requestCounter = 0; // next request returns fast 200
      slowRequestStarted = Promise.withResolvers<void>();
      slowRequestStarted.resolve();
      const h2 = await engine.startRun(singlePlan);
      const h2Events: RunEvent[] = [];
      const h2Drain = (async () => {
        for await (const ev of h2.events) h2Events.push(ev);
      })();
      await h2.done.catch(() => undefined);
      await h2Drain;

      engine.store.finalizeRun = origFinalizeRun;
      engine.store.getRunDetail = origGetRunDetail;

      expect(finalizeCalls).toBe(1);
      expect(
        h2Events.filter((e) => e.type === "run.completed").length,
      ).toBeLessThanOrEqual(1);

      // B2c. launchNewRun releases concurrency slot if setup/createRun throws
      const origCreateRun = engine.store.createRun.bind(engine.store);
      engine.store.createRun = () => {
        throw new Error("Simulated createRun failure");
      };
      try {
        await expect(engine.startRun(singlePlan)).rejects.toThrow(
          "Simulated createRun failure",
        );
      } finally {
        engine.store.createRun = origCreateRun;
      }

      // Slot must be released (maxConcurrentRuns === 1), so next run starts cleanly
      // B2d. effectiveAllowEnvRefs is included in Idempotency-Key payloadHash
      requestCounter = 0;
      slowRequestStarted = Promise.withResolvers<void>();
      slowRequestStarted.resolve();
      const idemPlan = RunPlanInputSchema.parse({
        baseUrl: `${server.url.origin}/v1`,
        apiKey: "sk-b2-idem-env-123456",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        preset: "smoke",
        suites: ["scenario"],
        scenarios: {
          cases: [
            {
              id: "idem-env",
              useTools: false,
              streams: [false],
              prompt: "47+19?",
              expectedText: "66",
            },
          ],
        },
        idempotencyKey: "idem-env-flag-check",
      });
      const allowEnvRefs = workers % 2 === 1;
      const h3 = await engine.startRun(idemPlan, { allowEnvRefs });
      await h3.done;

      let envConflict: unknown;
      try {
        await engine.startRun(idemPlan, { allowEnvRefs: !allowEnvRefs });
      } catch (err) {
        envConflict = err;
      }
      expect(envConflict).toBeInstanceOf(LLMCheckError);
      expect((envConflict as LLMCheckError).code).toBe("RUN_CONFLICT");
    } finally {
      process.off("unhandledRejection", onUnhandled);
      slowRequestStarted = Promise.withResolvers<void>();
      await engine.dispose();
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test.each([
    [500, Number.NaN],
    [429, 0],
    [503, Number.POSITIVE_INFINITY],
  ] as const)(
    "B3: disposal suppresses outage ticks, interrupts HTTP %i retries and isolates webhook failures at concurrency %s",
    verifyMonitorShutdown,
  );

  async function verifyMonitorShutdown(
    webhookStatus: number,
    maxConcurrency: number,
  ) {
    const dir = makeTempDir("rp-t7b-b3-");
    const dbPath = join(dir, "state.db");
    const requestReceived = Promise.withResolvers<void>();

    const slowRelay = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        requestReceived.resolve();
        await new Promise<void>((resolve) => {
          if (req.signal.aborted) {
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 10_000);
          req.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        return new Response("cancelled", { status: 499 });
      },
    });

    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath },
      blockPrivateNetwork: false,
    });

    try {
      engine.upsertTarget({
        name: "b3-target",
        baseUrl: `${slowRelay.url.origin}/v1`,
        apiKeyRef: "sk-b3-dispose-test-1234",
        protocols: ["openai-chat"],
      });
      const monitor = engine.createMonitor({
        name: "b3-mon-inflight",
        targetName: "b3-target",
        model: "gpt-5",
        protocol: "openai-chat",
        intervalSec: 60,
        preset: "smoke",
        enabled: true,
        consecutiveFailureThreshold: 1,
        webhooks: [
          { url: "https://hooks.example.test/never-called", format: "generic" },
        ],
      });

      // Start tick and wait until upstream request is actually in-flight
      const tickPromise = engine.runMonitorTick(monitor.id);
      await requestReceived.promise;

      // Dispose engine while tick is mid-flight (and verify repeated dispose is idempotent)
      await Promise.all([engine.dispose(), engine.dispose()]);
      const tickResult = await tickPromise;

      // Must return null cleanly (no Database has closed error, no false outage tick)
      expect(tickResult).toBeNull();

      const roDb = new Database(dbPath, { readonly: true });
      try {
        const ticks = roDb
          .query("SELECT * FROM monitor_ticks WHERE monitor_id = ?")
          .all(monitor.id);
        const deliveries = roDb
          .query("SELECT * FROM alert_deliveries WHERE monitor_id = ?")
          .all(monitor.id);
        expect(ticks.length).toBe(0);
        expect(deliveries.length).toBe(0);
      } finally {
        roDb.close();
      }
    } finally {
      await slowRelay.stop(true);
    }

    // B3b. Detached alert stuck in retry backoff does NOT stall engine.dispose()
    const dir2 = makeTempDir("rp-t7b-b3-retry-");
    const dbPath2 = join(dir2, "state.db");
    const firstAttemptHit = Promise.withResolvers<void>();
    let webhookHits = 0;
    const failingWebhook = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        webhookHits += 1;
        firstAttemptHit.resolve();
        return new Response("upstream error", { status: webhookStatus });
      },
    });
    const engine2 = new RelayAuditEngine({
      storeOptions: { dataDir: dir2, dbPath: dbPath2 },
      blockPrivateNetwork: false,
    });
    try {
      engine2.upsertTarget({
        name: "b3-retry-target",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKeyRef: "sk-b3-retry-123456",
        protocols: ["openai-chat"],
      });
      const mon2 = engine2.createMonitor({
        name: "b3-mon-retry",
        targetName: "b3-retry-target",
        model: "gpt-5",
        protocol: "openai-chat",
        intervalSec: 60,
        preset: "smoke",
        enabled: true,
        consecutiveFailureThreshold: 1,
        webhooks: [
          { url: `${failingWebhook.url.origin}/fail`, format: "generic" },
        ],
      });

      const origStartRun = engine2.startRun.bind(engine2);
      engine2.startRun = async () => {
        throw new Error("Simulated failure for retry alert test");
      };
      try {
        await engine2.runMonitorTick(mon2.id);
      } finally {
        engine2.startRun = origStartRun;
      }

      // Wait for the failed first attempt to enter retry backoff.
      await firstAttemptHit.promise;
      await Bun.sleep(25);

      const disposeStart = performance.now();
      await engine2.dispose();
      const disposeElapsed = performance.now() - disposeStart;

      // Without abortable retry backoff this would wait >= 21_000ms
      expect(disposeElapsed).toBeLessThan(800);
      expect(webhookHits).toBe(1);

      const roDb2 = new Database(dbPath2, { readonly: true });
      try {
        const deliveries = roDb2
          .query("SELECT status FROM alert_deliveries WHERE monitor_id = ?")
          .all(mon2.id) as Array<{ status: string }>;
        expect(deliveries).toEqual([{ status: "failed" }]);
      } finally {
        roDb2.close();
      }
    } finally {
      await failingWebhook.stop(true);
      rmSync(dir, { recursive: true, force: true });
      rmSync(dir2, { recursive: true, force: true });
    }

    // B3c. ProxySessionManager disposed guard prevents proxy restart after stop()
    const disposedProxy = new WireAuditProxy();
    const disposedStore = new SqliteStore({ dbPath: ":memory:" });
    const disposedSession = new ProxySessionManager({
      proxy: disposedProxy,
      connectionResolver: new ConnectionResolver({
        store: disposedStore,
        allowEnvRefs: false,
        allowStoredEnvRefs: false,
      }),
      maxConcurrentRuns: 2,
      blockPrivateNetwork: false,
    });
    try {
      await disposedSession.stop();
      expect(() => disposedSession.tryReserveSlot()).toThrow(LLMCheckError);
      await expect(disposedSession.ensureProxyStarted()).rejects.toMatchObject({
        code: "CANCELLED",
      });
      expect(() =>
        disposedSession.registerRoute({
          runId: "r_disp",
          caseId: "c_disp",
          protocol: "openai-chat",
          upstreamBaseUrl: "https://relay.example.test/v1",
          knownSecrets: [],
        }),
      ).toThrow(LLMCheckError);
    } finally {
      disposedStore.close();
    }

    // B3d. Invalid concurrency limits must still isolate per-webhook errors.
    const recordedUrls: string[] = [];
    let callCount = 0;
    await dispatchMonitorAlerts({
      store: {
        dataDir: tmpdir(),
        recordAlertDelivery(entry) {
          callCount += 1;
          if (callCount === 1) {
            throw new Error("Simulated DB error on first webhook");
          }
          recordedUrls.push(entry.webhookUrl);
        },
      },
      monitor: {
        id: "mon_nan",
        name: "mon_nan",
        targetId: null,
        targetName: "t",
        model: "gpt-5",
        protocol: "openai-chat",
        intervalSec: 60,
        preset: "smoke",
        mode: "availability",
        driftAlertThreshold: 75,
        enabled: true,
        consecutiveFailureThreshold: 1,
        webhooks: [
          { url: "https://hooks.example.test/one", format: "generic" },
          { url: "https://hooks.example.test/two", format: "generic" },
        ],
        createdAt: new Date().toISOString(),
      },
      tick: {
        id: "tick_nan",
        monitorId: "mon_nan",
        available: false,
        latencyMs: 10,
        checkedAt: new Date().toISOString(),
      },
      consecutiveFailures: 1,
      blockPrivateNetwork: false,
      retryDelaysMs: [0],
      maxConcurrency,
      fetcher: (async () =>
        new Response("ok", { status: 200 })) as unknown as typeof fetch,
    });
    expect(callCount).toBe(2);
    expect(recordedUrls.length).toBe(1);
  }

  test.each([1, 3])(
    "B4: channel checks enforce a %i-batch cap and drain overlapping cancel and close requests",
    verifyChannelShutdown,
  );

  async function verifyChannelShutdown(maxConcurrentBatches: number) {
    const planGate = Promise.withResolvers<void>();
    const planEntered = Promise.withResolvers<void>();
    let startRunCalls = 0;

    const fakeTarget = {
      id: "tgt_b4",
      name: "chan-a",
      baseUrl: "https://relay.example.test/v1",
      apiKeyPreview: "sk-***1234",
      protocols: ["openai-chat" as const],
      authOverrides: {},
      headers: {},
      queryParams: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const checkBody = {
      connections: [{ targetName: "chan-a" }],
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      level: "quick",
      agents: [],
      steps: 5,
      rounds: 1,
      maxUsd: 1,
    };

    // B4a. close() called while start() is awaiting validateAndPlan()
    const svc1 = new ChannelCheckService(
      {
        listTargets: () => [fakeTarget],
        getTestSet: () => null,
        listDrivers: async () => [],
        plan: async () => {
          planEntered.resolve();
          await planGate.promise;
          return {
            targetLabel: "chan-a",
            preset: "smoke",
            suites: ["scenario"],
            caseCount: 1,
            estimatedTotalTokens: 100,
            estimatedTotalUsd: 0.01,
            budgetLimitUsd: 1,
            cases: [],
          };
        },
        startRun: async () => {
          startRunCalls += 1;
          throw new Error("should never start run after close()");
        },
        getRun: () => null,
      },
      { maxConcurrentBatches: 2 },
    );

    const pendingStart = svc1.start(checkBody);
    await planEntered.promise;
    const closePromise = svc1.close();
    planGate.resolve();
    await closePromise;

    let startErr: unknown;
    try {
      await pendingStart;
    } catch (err) {
      startErr = err;
    }
    expect(startErr).toBeInstanceOf(LLMCheckError);
    expect((startErr as LLMCheckError).code).toBe("CANCELLED");
    expect(startRunCalls).toBe(0);
    expect(svc1.list()).toEqual([]);

    // Post-close start() also rejects immediately with CANCELLED
    let afterCloseErr: unknown;
    try {
      await svc1.start(checkBody);
    } catch (err) {
      afterCloseErr = err;
    }
    expect(afterCloseErr).toBeInstanceOf(LLMCheckError);
    expect((afterCloseErr as LLMCheckError).code).toBe("CANCELLED");

    // B4b. Concurrent cancel() and close() both await batch.done before resolving
    const runFinishGate = Promise.withResolvers<void>();
    const runStarted = Promise.withResolvers<void>();
    let batchFinished = false;

    const svc2 = new ChannelCheckService(
      {
        listTargets: () => [fakeTarget],
        getTestSet: () => null,
        listDrivers: async () => [],
        plan: async () => ({
          targetLabel: "chan-a",
          preset: "smoke",
          suites: ["scenario"],
          caseCount: 1,
          estimatedTotalTokens: 100,
          estimatedTotalUsd: 0.01,
          budgetLimitUsd: 1,
          cases: [],
        }),
        startRun: async () => {
          runStarted.resolve();
          const done = runFinishGate.promise.then((): RunSummary => {
            batchFinished = true;
            return {
              id: "run_b4_cancel",
              targetName: "chan-a",
              preset: "smoke",
              models: ["gpt-5"],
              protocols: ["openai-chat"],
              suites: ["scenario"],
              status: "cancelled",
              budgetLimitUsd: 1,
              estimatedCostUsd: 0,
              totalInputTokens: 0,
              totalOutputTokens: 0,
              caseTotal: 1,
              casePassed: 0,
              caseFlaky: 0,
              caseFailed: 0,
              caseWarned: 0,
              rubricId: "relay-production",
              rubricVersion: "1.0.0",
              traceMode: "compact",
              errorBreakdown: {},
              scorecard: emptyScorecard(),
              gatePassed: false,
              gateFailures: [],
              startedAt: new Date().toISOString(),
              createdAt: new Date().toISOString(),
            };
          });
          const emptyEvents: AsyncIterable<RunEvent> = {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  await runFinishGate.promise;
                  return { done: true as const, value: undefined };
                },
              };
            },
          };
          const handle: RunHandle = {
            runId: "run_b4_cancel",
            events: emptyEvents,
            done,
            subscribeFrom: () => emptyEvents,
            cancel: async () => {
              await runFinishGate.promise;
            },
          };
          return handle;
        },
        getRun: () => null,
      },
      { maxConcurrentBatches },
    );

    const launched = await svc2.start(checkBody);
    for (let i = 1; i < maxConcurrentBatches; i++) await svc2.start(checkBody);
    await runStarted.promise;

    // B4c. Dynamic error message when maxConcurrentBatches !== 2
    let capErr: unknown;
    try {
      await svc2.start(checkBody);
    } catch (err) {
      capErr = err;
    }
    expect(capErr).toBeInstanceOf(LLMCheckError);
    expect((capErr as LLMCheckError).code).toBe("RATE_LIMITED");
    expect((capErr as LLMCheckError).message).toBe(
      `Maximum concurrent checks (${maxConcurrentBatches}) reached`,
    );

    // Concurrent cancel #1, cancel #2, and close() must ALL wait until runFinishGate resolves
    let secondCancelResolvedEarly = false;
    const closeFirst = maxConcurrentBatches > 1 ? svc2.close() : undefined;
    const c1 = svc2.cancel(launched.id);
    const c2 = svc2.cancel(launched.id).then((rep) => {
      if (!batchFinished) secondCancelResolvedEarly = true;
      return rep;
    });
    const cl = closeFirst ?? svc2.close();

    await Bun.sleep(40);
    expect(secondCancelResolvedEarly).toBe(false);
    expect(batchFinished).toBe(false);

    runFinishGate.resolve();
    const [rep1, rep2] = await Promise.all([c1, c2, cl]);
    expect(batchFinished).toBe(true);
    expect(secondCancelResolvedEarly).toBe(false);
    expect(rep1.status).toBe("cancelled");
    expect(rep2.status).toBe("cancelled");
  }

  test.each([
    ["WAL", "headers_json"],
    ["DELETE", "query_params_json"],
  ] as const)(
    "B5: concurrent %s migrations, deletion with unreadable %s, URL secret collection and HTML escaping",
    verifyMigration,
  );

  async function verifyMigration(
    journal: "WAL" | "DELETE",
    column: "headers_json" | "query_params_json",
  ) {
    const dir = makeTempDir("rp-t7b-b5-");
    const dbPath = join(dir, "concurrent-migrate.db");

    try {
      // Pre-initialize file at user_version = 0.
      const initDb = new Database(dbPath, { create: true });
      initDb.exec(`PRAGMA journal_mode = ${journal};`);
      initDb.close();

      // Spawn a real second Bun process holding BEGIN IMMEDIATE write lock for 250ms
      const childScript = `
        import { Database } from "bun:sqlite";
        const db = new Database(${JSON.stringify(dbPath)});
        db.exec("PRAGMA busy_timeout = 3000;");
        db.exec("BEGIN IMMEDIATE;");
        db.exec("CREATE TABLE IF NOT EXISTS _lock_probe (id INTEGER);");
        console.log("LOCKED");
        await Bun.sleep(250);
        db.exec("COMMIT;");
        db.close();
      `;
      const proc = Bun.spawn(["bun", "-e", childScript], {
        stdout: "pipe",
        stderr: "pipe",
      });

      // Wait until child prints LOCKED
      const reader = proc.stdout.getReader();
      let buf = "";
      while (!buf.includes("LOCKED")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf += new TextDecoder().decode(chunk.value);
      }
      reader.releaseLock();
      expect(buf).toContain("LOCKED");

      const mainDb = new Database(dbPath);
      try {
        mainDb.exec("PRAGMA busy_timeout = 3000;");
        // With DEFERRED transaction, PRAGMA user_version takes SHARED lock and
        // upgrading to RESERVED fails immediately with SQLITE_BUSY ignoring busy_timeout.
        // With BEGIN IMMEDIATE, SQLite waits cleanly for child COMMIT and succeeds!
        const res = migrateSqliteDatabase(mainDb);
        expect(res.currentVersion).toBe(SCHEMA_VERSION);
        expect(getSchemaVersion(mainDb)).toBe(SCHEMA_VERSION);
      } finally {
        mainDb.close();
        await proc.exited;
      }

      // B5b. deleteTarget works even when stored ciphertext is corrupted (e.g. rotated master key)
      const storeDir = join(dir, "store");
      const storeDbPath = join(storeDir, "state.db");
      const store = new SqliteStore({ dataDir: storeDir, dbPath: storeDbPath });
      try {
        const created = store.upsertTarget({
          name: "corrupted-target",
          baseUrl:
            "https://user:urlpass-secret-99@relay.example.test/v1?api_key=qsecret-887766",
          apiKeyRef: "opaque-target-key-123456",
          protocols: ["openai-chat"],
          headers: { "x-secret": "hdr-secret-112233" },
          queryParams: { token: "query-secret-445566" },
        });

        // Verify tryCollectTargetSecrets extracts URL password & sensitive query param
        const resolver = new ConnectionResolver({
          store,
          allowEnvRefs: false,
          allowStoredEnvRefs: false,
        });
        const collected = resolver.tryCollectTargetSecrets("corrupted-target");
        expect(collected).toContain("urlpass-secret-99");
        expect(collected).toContain("qsecret-887766");
        expect(collected).toContain("opaque-target-key-123456");

        // Corrupt one persisted field so getTargetByName() throws.
        const rawDb = new Database(storeDbPath);
        try {
          rawDb
            .query(`UPDATE targets SET ${column} = ? WHERE id = ?`)
            .run("enc:v1:corrupted:ciphertext:data", created.id);
        } finally {
          rawDb.close();
        }

        // getTargetByName now fails decryption, but tryCollectTargetSecrets must NOT throw
        expect(() => store.getTargetByName("corrupted-target")).toThrow();
        expect(resolver.tryCollectTargetSecrets("corrupted-target")).toEqual(
          [],
        );

        // deleteTarget must still succeed without decrypting!
        expect(
          store.deleteTarget(
            column === "headers_json" ? "corrupted-target" : created.id,
          ),
        ).toBe(true);
        expect(store.deleteTarget(created.id)).toBe(false);
      } finally {
        store.close();
      }

      // B5d. HTML viewer script wraps numeric metrics in esc(...)
      expect(HTML_REPORT_VIEWER_SCRIPT).not.toContain(
        "' + (wf?.ttfbMs ?? \"-\") + '",
      );
      expect(HTML_REPORT_VIEWER_SCRIPT).not.toContain(
        "' + Math.round(c.durationMs) + 'ms",
      );
      expect(HTML_REPORT_VIEWER_SCRIPT).not.toContain(
        "attempts=' + (c.attempts || 1)",
      );
      expect(HTML_REPORT_VIEWER_SCRIPT).not.toContain(
        "' + Math.round(w.timings.totalMs) + 'ms",
      );
      expect(HTML_REPORT_VIEWER_SCRIPT).toContain('esc(wf?.ttfbMs ?? "-")');
      expect(HTML_REPORT_VIEWER_SCRIPT).toContain(
        "esc(Math.round(c.durationMs))",
      );
      expect(HTML_REPORT_VIEWER_SCRIPT).toContain("esc(c.attempts || 1)");
      expect(HTML_REPORT_VIEWER_SCRIPT).toContain(
        "esc(Math.round(w.timings.totalMs))",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("@llmcheck/core streamRunToCompletion lifecycle regressions", () => {
  const sampleInput = RunPlanInputSchema.parse({
    baseUrl: "https://relay.example.test/v1",
    apiKey: "sk-b3-test-12345678",
    models: ["gpt-5"],
    protocols: ["openai-chat"],
    preset: "smoke",
  });

  test.each([
    [new Error("pre-aborted"), "Pre-cancelled by caller"],
    ["reason from scheduler", undefined],
    [undefined, "已取消"],
  ] as const)(
    "B3a: a pre-aborted signal (%s) rejects immediately and starts no run",
    verifyPreAbort,
  );

  async function verifyPreAbort(reason: unknown, cancelReason?: string) {
    let startRunCalls = 0;
    const ac = new AbortController();
    ac.abort(reason);

    let caught: unknown;
    try {
      await streamRunToCompletion(
        {
          startRun: async () => {
            startRunCalls += 1;
            throw new Error("startRun must not be called when already aborted");
          },
        },
        sampleInput,
        {
          signal: ac.signal,
          cancelReason,
        },
      );
    } catch (err) {
      caught = err;
    }

    expect(startRunCalls).toBe(0);
    expect(caught).toBeInstanceOf(LLMCheckError);
    expect((caught as LLMCheckError).code).toBe("CANCELLED");
    expect((caught as LLMCheckError).message).toBe(
      cancelReason ?? "Aborted by caller",
    );
  }

  test.each([1, 2, 7])(
    "B3b: a consumer failure on event %i drains the run and preserves the first error even if cancellation rejects",
    verifyConsumerFailure,
  );

  async function verifyConsumerFailure(failAt: number) {
    let cancelReasonReceived: string | undefined;
    let doneResolved = false;
    const doneGate = Promise.withResolvers<RunSummary>();

    const dummySummary: RunSummary = {
      id: "run_b3_on_event",
      targetName: "t",
      preset: "smoke",
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      suites: ["protocol"],
      status: "cancelled",
      budgetLimitUsd: 1,
      estimatedCostUsd: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      caseTotal: 1,
      casePassed: 0,
      caseFlaky: 0,
      caseFailed: 0,
      caseWarned: 0,
      rubricId: "relay-production",
      rubricVersion: "1.0.0",
      traceMode: "compact",
      errorBreakdown: {},
      scorecard: emptyScorecard(),
      gatePassed: false,
      gateFailures: [],
      startedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };

    const events: AsyncIterable<RunEvent> = {
      [Symbol.asyncIterator]() {
        let emitted = 0;
        return {
          async next() {
            if (++emitted === 1) {
              return {
                done: false as const,
                value: {
                  type: "run.started",
                  seq: 1,
                  runId: "run_b3_on_event",
                  timestamp: new Date().toISOString(),
                  totalCases: 1,
                  targetName: "t",
                },
              };
            }
            if (emitted <= failAt + 1)
              return {
                done: false as const,
                value: {
                  type: "budget.updated",
                  seq: emitted,
                  runId: dummySummary.id,
                  timestamp: new Date().toISOString(),
                  estimatedCostUsd: 0,
                  budgetLimitUsd: 1,
                  totalTokens: emitted,
                },
              };
            return { done: true as const, value: undefined };
          },
        };
      },
    };

    let onCompleteCalled = false;
    let seen = 0;
    const runPromise = streamRunToCompletion(
      {
        startRun: async () => ({
          runId: "run_b3_on_event",
          events,
          done: doneGate.promise.then((s) => {
            doneResolved = true;
            return s;
          }),
          subscribeFrom: () => events,
          cancel: async (reason) => {
            cancelReasonReceived = reason;
            // Delay done slightly to verify streamRunToCompletion awaits handle.done
            setTimeout(() => doneGate.resolve(dummySummary), 25);
            if (failAt > 1) throw new Error("Cancellation failed");
          },
        }),
      },
      sampleInput,
      {
        onEvent: () => {
          if (++seen === failAt) throw new Error("Consumer callback exploded");
        },
        onComplete: () => {
          onCompleteCalled = true;
        },
      },
    );

    let thrown: unknown;
    try {
      await runPromise;
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(seen).toBe(failAt);
    expect((thrown as Error).message).toBe("Consumer callback exploded");
    expect(cancelReasonReceived).toBe("Event consumer failed");
    expect(doneResolved).toBe(true);
    expect(onCompleteCalled).toBe(false);

    // Verify rejecting handle.cancel() inside onAbort does not emit unhandledRejection
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const abortAc = new AbortController();
      let abortCalls = 0;
      const abortGate = Promise.withResolvers<void>();
      const abortEvents: AsyncIterable<RunEvent> = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              await abortGate.promise;
              return { done: true as const, value: undefined };
            },
          };
        },
      };
      const abortRun = streamRunToCompletion(
        {
          startRun: async () => ({
            runId: "run_b3_abort_reject",
            events: abortEvents,
            done: abortGate.promise.then(() => dummySummary),
            subscribeFrom: () => abortEvents,
            cancel: async () => {
              abortCalls++;
              abortGate.resolve();
              throw new Error("Transient cancel rejection");
            },
          }),
        },
        sampleInput,
        { signal: abortAc.signal },
      );
      // Exercise both abort before startRun resolves and abort during stream drain.
      if (failAt === 1) await Bun.sleep(10);
      abortAc.abort();
      await abortRun;
      expect(abortCalls).toBe(1);
      await Bun.sleep(20);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }
});

test("INV-13c: slow subscribers receive the complete persisted suffix even across multiple evictions", async () => {
  for (const capacity of [1, 2, 5]) {
    for (const after of [0, 1, 4]) {
      for (const firstBatch of [after + 1, after + capacity + 2]) {
        const log: RunEvent[] = [];
        const channel = new RunEventChannel((seq) => log.slice(seq), capacity);
        const append = (count: number) => {
          for (let n = 0; n < count; n++) {
            const event: RunEvent = {
              seq: channel.nextSeq(),
              runId: "slow",
              timestamp: "2026-12-01",
              type: "budget.updated",
              totalTokens: log.length,
              estimatedCostUsd: 0,
              budgetLimitUsd: 1,
            };
            log.push(event);
            channel.emit(event);
          }
        };
        append(firstBatch);
        const stream = channel.subscribe(after)[Symbol.asyncIterator]();
        const received = [(await stream.next()).value];
        append(capacity + 1);
        channel.close();
        for (
          let next = await stream.next();
          !next.done;
          next = await stream.next()
        ) {
          received.push(next.value);
        }
        expect(received).toEqual(log.slice(after));
      }
    }
  }
});

test("an event emitted while the iterator is paused needs no further wake-up", async () => {
  const channel = new RunEventChannel();
  const ac = new AbortController();
  const events = channel.subscribe(0, ac.signal)[Symbol.asyncIterator]();
  for (let i = 1; i <= 3; i++) {
    const event: RunEvent = {
      seq: channel.nextSeq(),
      runId: "live",
      timestamp: "2026-12-01",
      type: "budget.updated",
      totalTokens: i,
      estimatedCostUsd: 0,
      budgetLimitUsd: 1,
    };
    channel.emit(event);
    // Cancel at the next turn so a lost wake-up fails deterministically.
    const cancel = setTimeout(() => ac.abort(), 0);
    const next = await events.next();
    clearTimeout(cancel);
    expect(next.value).toEqual(event);
  }
  const pending = events.next();
  ac.abort();
  expect((await pending).done).toBe(true);
});

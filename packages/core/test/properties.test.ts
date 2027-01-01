import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type {
  CaseResult,
  CaseStatus,
  CaseTrajectoryArtifact,
  RunDetail,
  RunEvent,
  RunStatus,
  StabilityOptions,
} from "@llmcheck/spec";
import {
  ALPHA_LOWER,
  SECRET_CHARS,
  forAll,
  forAllAsync,
} from "@llmcheck/spec/testing";
import { buildSuiteCases, findCatalogRuleForCase } from "@llmcheck/suites";
import {
  BudgetGuard,
  RelayAuditEngine,
  RunEventChannel,
  SqliteStore,
  computeScorecard,
  computeRunSummaryMetrics,
  extractEvaluationMetrics,
  diffRunDetails,
  dispatchMonitorAlerts,
  emptyScorecard,
  formatReportHtml,
  formatReportJunitXml,
  protectApiKeyRef,
  resolveApiKeyRef,
} from "../src/index.ts";
import { FaultyRelayMockServer } from "@llmcheck/test-fixtures";

function makeCase(
  overrides: Partial<CaseResult> & { caseId: string; status: CaseStatus },
): CaseResult {
  return {
    id: `cid_${overrides.caseId}_${Math.random().toString(36).slice(2, 6)}`,
    runId: "run_prop",
    seq: 1,
    suiteId: "protocol",
    title: overrides.caseId,
    protocol: "openai-chat",
    driver: "raw",
    model: "gpt-5",
    severity: "critical",
    attempts: 1,
    durationMs: 42,
    assertions: [],
    diagnostics: [],
    metrics: {},
    wireIds: [],
    createdAt: "2026-12-16T00:00:00.000Z",
    ...overrides,
  };
}

describe("@llmcheck/core property & invariant tests", () => {
  test("INV-04: saved target credential-origin binding blocks cross-origin baseUrl override and host env key leaks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rp-inv04-"));
    const prevEnvKey = process.env.LLMCHECK_API_KEY;
    process.env.LLMCHECK_API_KEY = "sk-host-env-secret-must-never-leak";
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "test.db") },
      allowEnvRefs: false,
      allowStoredEnvRefs: true,
    });
    try {
      engine.upsertTarget({
        name: "trusted-relay",
        baseUrl: "https://trusted.example.com/v1",
        apiKeyRef: "sk-saved-target-secret-99999",
        protocols: ["openai-chat"],
      });

      // Capture server to prove host LLMCHECK_API_KEY is NEVER sent to an ad-hoc URL when allowEnvRefs=false
      const seenAuthHeaders: string[] = [];
      const captureServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          seenAuthHeaders.push(req.headers.get("authorization") ?? "");
          return Response.json({
            id: "chatcmpl-1",
            model: "gpt-5",
            choices: [
              {
                message: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
          });
        },
      });

      try {
        await forAllAsync(
          {
            name: "INV-04 credential-origin binding",
            seed: 0x5004,
            trials: 50,
          },
          async (rng) => {
            const attackerHost = `evil-${rng.string(ALPHA_LOWER, 4, 10)}.example.net`;
            const attackerUrl = `https://${attackerHost}/v1`;

            // Attempting to pair saved targetName with a different baseUrl without explicit apiKey MUST fail
            await expect(
              engine.startRun({
                targetName: "trusted-relay",
                baseUrl: attackerUrl,
                models: ["gpt-5"],
                protocols: ["openai-chat"],
                crossProtocolMatrix: false,
                drivers: ["raw"],
                preset: "smoke",
                concurrency: 1,
                budget: { maxUsd: 1, maxTokens: 10_000, timeoutMs: 5000 },
              }),
            ).rejects.toThrow(/origin|baseUrl|credentials/i);

            await expect(
              engine.calibrateFingerprint({
                targetName: "trusted-relay",
                baseUrl: attackerUrl,
                modelId: "gpt-5",
                protocol: "openai-chat",
                family: "openai-gpt",
                samplesPerCell: 2,
              }),
            ).rejects.toThrow(/origin|baseUrl|credentials/i);

            // Passing env:* explicitly when allowEnvRefs=false MUST be rejected
            await expect(
              engine.startRun({
                baseUrl: attackerUrl,
                apiKey: "env:LLMCHECK_API_KEY",
                models: ["gpt-5"],
                protocols: ["openai-chat"],
                crossProtocolMatrix: false,
                drivers: ["raw"],
                preset: "smoke",
                concurrency: 1,
                budget: { maxUsd: 1, maxTokens: 10_000, timeoutMs: 5000 },
              }),
            ).rejects.toThrow(/env:\*/i);
          },
        );

        // Ad-hoc baseUrl without apiKey MUST NOT leak host LLMCHECK_API_KEY when allowEnvRefs=false
        const anonHandle = await engine.startRun({
          baseUrl: `http://127.0.0.1:${captureServer.port}`,
          models: ["gpt-5"],
          protocols: ["openai-chat"],
          crossProtocolMatrix: false,
          drivers: ["raw"],
          preset: "smoke",
          suites: ["protocol"],
          concurrency: 1,
          budget: { maxUsd: 1, maxTokens: 10_000, timeoutMs: 5000 },
        });
        await anonHandle.done;
        expect(seenAuthHeaders.length).toBeGreaterThan(0);
        for (const auth of seenAuthHeaders) {
          expect(auth).not.toContain("sk-host-env-secret-must-never-leak");
          expect(auth).toBe("Bearer sk-anonymous-probe");
        }
      } finally {
        captureServer.stop(true);
      }
    } finally {
      if (prevEnvKey === undefined) {
        delete process.env.LLMCHECK_API_KEY;
      } else {
        process.env.LLMCHECK_API_KEY = prevEnvKey;
      }
      await engine.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("INV-09: BudgetGuard is strictly monotonic, immune to negative/NaN tokens, and sticky once exceeded", () => {
    forAll(
      { name: "INV-09 BudgetGuard monotonicity", seed: 0x5009, trials: 200 },
      (rng) => {
        const ac = new AbortController();
        const maxUsd = rng.float(0.01, 2.0);
        const maxTokens = rng.int(500, 20_000);
        const guard = new BudgetGuard(
          { maxUsd, maxTokens, timeoutMs: 60_000 },
          ac,
        );

        let prevCost = 0;
        let prevTokens = 0;
        let wasExceeded = false;

        const steps = rng.int(3, 15);
        for (let s = 0; s < steps; s++) {
          const poisoned = rng.bool(0.25);
          const snap = guard.record(
            rng.pick(["gpt-5", "claude-opus-4-6", "gemini-3-pro"]),
            poisoned
              ? {
                  inputTokens: rng.pick([-1000, Number.NaN, -1]),
                  outputTokens: rng.pick([-500, Number.NEGATIVE_INFINITY, 0]),
                  estimatedCostUsd: rng.pick([-5, Number.NaN, undefined]),
                }
              : {
                  inputTokens: rng.int(0, 4000),
                  outputTokens: rng.int(0, 2000),
                },
            rng.pick(["openai-chat", "anthropic-messages", "gemini-generate"]),
          );

          expect(snap.estimatedCostUsd).toBeGreaterThanOrEqual(prevCost);
          expect(snap.totalTokens).toBeGreaterThanOrEqual(prevTokens);
          if (wasExceeded) {
            expect(snap.exceeded).toBe(true);
            expect(ac.signal.aborted).toBe(true);
          }
          if (snap.exceeded) {
            expect(ac.signal.aborted).toBe(true);
            expect(snap.exceededReason).toBeDefined();
            wasExceeded = true;
          }
          prevCost = snap.estimatedCostUsd;
          prevTokens = snap.totalTokens;
        }
      },
    );
  });

  test("INV-12: computeScorecard bounds & non-double-weighting; diffRunDetails is strictly antisymmetric", () => {
    const statuses: readonly CaseStatus[] = [
      "passed",
      "flaky",
      "warning",
      "failed",
      "error",
      "skipped",
    ];
    const suites = [
      "protocol",
      "negative",
      "thinking",
      "usage",
      "stability",
      "long-task",
    ] as const;

    forAll(
      {
        name: "INV-12 scorecard bounds & diff antisymmetry",
        seed: 0x5012,
        trials: 200,
      },
      (rng) => {
        // 1. Scorecard non-double-weighting when stability did NOT run
        const protocolOnly = Array.from({ length: rng.int(1, 6) }, (_, i) =>
          makeCase({
            caseId: `proto.${i}`,
            suiteId: "protocol",
            status: rng.pick(statuses),
          }),
        );
        const sc = computeScorecard(protocolOnly, []);
        expect(sc.overall).toBeGreaterThanOrEqual(0);
        expect(sc.overall).toBeLessThanOrEqual(100);
        expect(sc.stability.testedCount).toBe(0);
        expect(sc.stability.score).toBe(0);
        expect(sc.billingIntegrity.testedCount).toBe(0);
        expect(sc.billingIntegrity.score).toBe(0);
        expect(sc.modelAuthenticity.testedCount).toBe(0);
        expect(sc.modelAuthenticity.score).toBe(0);

        // 2. Antisymmetry of diffRunDetails(A, B) vs diffRunDetails(B, A)
        const sharedCount = rng.int(2, 8);
        const casesA: CaseResult[] = [];
        const casesB: CaseResult[] = [];
        for (let i = 0; i < sharedCount; i++) {
          const cid = `case.${i}`;
          const suiteId = rng.pick(suites);
          casesA.push(
            makeCase({ caseId: cid, suiteId, status: rng.pick(statuses) }),
          );
          casesB.push(
            makeCase({ caseId: cid, suiteId, status: rng.pick(statuses) }),
          );
        }
        const scA = computeScorecard(casesA, []);
        const scB = computeScorecard(casesB, []);
        const baseDetail = (
          id: string,
          cases: CaseResult[],
          scorecard: typeof scA,
        ): RunDetail => ({
          id,
          targetName: "t",
          preset: "standard",
          models: ["gpt-5"],
          protocols: ["openai-chat"],
          suites: ["protocol"],
          status: "completed",
          estimatedCostUsd: 0.01,
          budgetLimitUsd: 1,
          totalInputTokens: 100,
          totalOutputTokens: 50,
          caseTotal: cases.length,
          casePassed: cases.filter((c) => c.status === "passed").length,
          caseFailed: cases.filter(
            (c) => c.status === "failed" || c.status === "error",
          ).length,
          caseWarned: cases.filter((c) => c.status === "warning").length,
          caseFlaky: cases.filter((c) => c.status === "flaky").length,
          scorecard,
          gatePassed: true,
          gateFailures: [],
          errorBreakdown: {},
          rubricId: "relay-production",
          rubricVersion: "1.0.0",
          traceMode: "compact",
          startedAt: "2026-12-16T00:00:00.000Z",
          createdAt: "2026-12-16T00:00:00.000Z",
          config: {
            models: ["gpt-5"],
            protocols: ["openai-chat"],
            crossProtocolMatrix: false,
            drivers: ["raw"],
            preset: "standard",
            concurrency: 1,
            budget: { maxUsd: 1, maxTokens: 10000, timeoutMs: 10000 },
          },
          cases,
          fingerprintReports: [],
        });

        const detA = baseDetail("run_a", casesA, scA);
        const detB = baseDetail("run_b", casesB, scB);
        const diffAB = diffRunDetails(detA, detB);
        const diffBA = diffRunDetails(detB, detA);

        expect(diffAB.overallDelta + diffBA.overallDelta).toBe(0);
        expect(diffAB.stabilityDelta + diffBA.stabilityDelta).toBe(0);
        expect(diffAB.protocolDelta + diffBA.protocolDelta).toBe(0);
        expect(diffAB.billingDelta + diffBA.billingDelta).toBe(0);
        expect(diffAB.authenticityDelta + diffBA.authenticityDelta).toBe(0);
        expect(diffAB.regressions.map((r) => r.caseId).sort()).toEqual(
          diffBA.improvements.map((r) => r.caseId).sort(),
        );
        expect(diffAB.improvements.map((r) => r.caseId).sort()).toEqual(
          diffBA.regressions.map((r) => r.caseId).sort(),
        );
      },
    );
  });

  test("INV-13a: SQLite immutability trigger blocks inserts into terminal runs; PID/instance crash recovery never kills live runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "rp-inv13-"));
    const dbPath = join(dir, "test.db");
    const store1 = new SqliteStore({ dataDir: dir, dbPath });
    try {
      const dummyCfg = {
        models: ["gpt-5"],
        protocols: ["openai-chat" as const],
        crossProtocolMatrix: false,
        drivers: ["raw" as const],
        preset: "smoke" as const,
        concurrency: 1,
        budget: { maxUsd: 1, maxTokens: 10000, timeoutMs: 5000 },
      };

      // 1. Trigger blocks inserts into ALL 5 terminal statuses
      const terminals: RunStatus[] = [
        "completed",
        "failed",
        "cancelled",
        "budget_exceeded",
        "aborted_on_restart",
      ];
      for (const st of terminals) {
        const runId = `run_term_${st}`;
        store1.createRun({
          id: runId,
          targetId: null,
          targetName: "t",
          config: dummyCfg,
          budgetLimitUsd: 1,
          caseTotal: 1,
          scorecard: emptyScorecard(),
        });
        store1.finalizeRun({
          id: runId,
          status: st,
          estimatedCostUsd: 0,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          casePassed: 0,
          caseFailed: 0,
          caseWarned: 0,
          scorecard: emptyScorecard(),
          fingerprintReports: [],
          gatePassed: st === "completed",
          gateFailures: [],
        });

        expect(() =>
          store1.insertCaseResult(
            makeCase({ runId, caseId: "late_case", status: "passed" }),
          ),
        ).toThrow(/Cannot insert case into terminal run/);
      }

      // 2. Live run owned by store1 must NOT be aborted by a second store (e.g. `cli doctor`)
      store1.createRun({
        id: "run_live_active",
        targetId: null,
        targetName: "t",
        config: dummyCfg,
        budgetLimitUsd: 1,
        caseTotal: 1,
        scorecard: emptyScorecard(),
      });
      // Dead PID run MUST be recovered
      store1.createRun({
        id: "run_dead_pid",
        targetId: null,
        targetName: "t",
        config: dummyCfg,
        budgetLimitUsd: 1,
        caseTotal: 1,
        scorecard: emptyScorecard(),
        ownerPid: 999_999,
      });

      const store2 = new SqliteStore({ dataDir: dir, dbPath });
      try {
        const recovered = store2.recoverInterruptedRuns();
        expect(recovered).toBe(1);
        expect(store2.getRunDetail("run_live_active")?.status).toBe("running");
        expect(store2.getRunDetail("run_dead_pid")?.status).toBe(
          "aborted_on_restart",
        );
      } finally {
        store2.close();
      }

      // 3. Once store1 closes without finalizing run_live_active, a fresh store recovers it!
      store1.close();
      const store3 = new SqliteStore({ dataDir: dir, dbPath });
      try {
        const recoveredAfterClose = store3.recoverInterruptedRuns();
        expect(recoveredAfterClose).toBe(1);
        expect(store3.getRunDetail("run_live_active")?.status).toBe(
          "aborted_on_restart",
        );
      } finally {
        store3.close();
      }
    } finally {
      try {
        store1.close();
      } catch {
        // already closed
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("INV-13b: buildSuiteCases guarantees 100% unique caseIds across arbitrary multi-model matrices and avoids duplicating shared modalities", () => {
    const allProtocols = [
      "openai-chat",
      "openai-responses",
      "anthropic-messages",
      "gemini-generate",
    ] as const;
    const allSuites = [
      "protocol",
      "negative",
      "prompt-integrity",
      "thinking",
      "usage",
      "fingerprint",
      "long-task",
      "multimodal",
      "embeddings",
      "stability",
    ] as const;

    forAll(
      { name: "INV-13 multi-model unique caseIds", seed: 0x5013, trials: 100 },
      (rng) => {
        const modelCount = rng.int(1, 3);
        const models = Array.from({ length: modelCount }, (_, i) =>
          rng.pick([
            `gpt-5-${i}`,
            `claude-opus-4-6-${i}`,
            `gemini-3-pro-${i}`,
            `custom/model:${i}`,
          ]),
        );
        const protoCount = rng.int(1, 4);
        const protocols = rng.shuffle(allProtocols).slice(0, protoCount);
        const suites = rng
          .shuffle(allSuites)
          .slice(0, rng.int(2, allSuites.length));

        const crossProtocolMatrix = rng.bool(0.25);
        const cases = buildSuiteCases({
          models,
          protocols,
          crossProtocolMatrix,
          drivers: ["raw", "openai-sdk", "anthropic-sdk", "gemini-sdk"],
          preset: rng.pick(["smoke", "standard", "full"]),
          suites,
          concurrency: 2,
          budget: { maxUsd: 5, maxTokens: 200_000, timeoutMs: 30_000 },
        });

        const ids = cases.map((c) => c.caseId);
        expect(new Set(ids).size).toBe(ids.length);

        // Catalog matcher MUST never throw and MUST resolve a rule for every generated caseId (B-1 regression)
        for (const cid of ids) {
          const rule = findCatalogRuleForCase(cid);
          expect(rule).toBeDefined();
        }

        // Embeddings and shared audio/video modalities must not multiply by model count
        const hasGeminiProto =
          crossProtocolMatrix || protocols.includes("gemini-generate");
        const hasNonGeminiProto =
          crossProtocolMatrix || protocols.some((p) => p !== "gemini-generate");
        const expectedFamilyCount =
          (hasNonGeminiProto ? 1 : 0) + (hasGeminiProto ? 1 : 0);

        const embedCases = cases.filter((c) => c.suiteId === "embeddings");
        expect(embedCases.length).toBe(
          suites.includes("embeddings") ? expectedFamilyCount : 0,
        );
        const ttsCases = cases.filter((c) =>
          c.caseId.startsWith("multimodal.audio_tts"),
        );
        const sttCases = cases.filter((c) =>
          c.caseId.startsWith("multimodal.audio_stt"),
        );
        const videoCases = cases.filter((c) => c.caseId.includes("video_gen"));
        const wsCases = cases.filter((c) =>
          c.caseId.includes("audio_realtime_ws"),
        );
        if (suites.includes("multimodal")) {
          expect(ttsCases.length).toBe(1);
          expect(sttCases.length).toBe(1);
          expect(videoCases.length).toBe(expectedFamilyCount);
          expect(wsCases.length).toBe(expectedFamilyCount);
        } else {
          expect(ttsCases.length).toBe(0);
        }
      },
    );
  });

  test("INV-13c: RunEventChannel backfills evicted events without gaps, concurrent requests deduplicate and alerts block redirects and redact URLs", async () => {
    // 1. Resume from a cursor older than the channel's retained history.
    const persisted: RunEvent[] = [];
    const channel = new RunEventChannel(
      (afterSeq) => persisted.filter((e) => e.seq > afterSeq),
      50, // small ring buffer to stress eviction
    );
    for (let i = 1; i <= 150; i++) {
      const ev: RunEvent = {
        seq: channel.nextSeq(),
        runId: "run_ev",
        timestamp: "2026-12-16T00:00:00.000Z",
        type: "case.started",
        caseId: `case-${i}`,
        suiteId: "protocol",
        protocol: "openai-chat",
        driver: "raw",
        model: "gpt-5",
        title: `msg-${i}`,
      };
      persisted.push(ev);
      channel.emit(ev);
    }
    channel.close();

    const received: number[] = [];
    for await (const ev of channel.subscribe(10)) {
      received.push(ev.seq);
    }
    expect(received.length).toBe(140);
    expect(received[0]).toBe(11);
    expect(received[received.length - 1]).toBe(150);
    // Verify strictly contiguous with zero duplicates or gaps
    for (let i = 0; i < received.length; i++) {
      expect(received[i]).toBe(11 + i);
    }

    // 2. Concurrent 5-way Idempotency-Key deduplication
    const dir = mkdtempSync(join(tmpdir(), "rp-idem-"));
    const mock = new FaultyRelayMockServer("healthy");
    const started = await mock.start();
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "test.db") },
    });
    try {
      const plan = {
        baseUrl: started.baseUrl,
        apiKey: "sk-idem-test-123456",
        idempotencyKey: "idem-race-key-001",
        models: ["gpt-5"],
        protocols: ["openai-chat" as const],
        crossProtocolMatrix: false,
        drivers: ["raw" as const],
        preset: "smoke" as const,
        suites: ["protocol" as const],
        concurrency: 1,
        budget: { maxUsd: 1, maxTokens: 50_000, timeoutMs: 15_000 },
      };
      const handles = await Promise.all(
        Array.from({ length: 5 }, () => engine.startRun(plan)),
      );
      const uniqueRunIds = new Set(handles.map((h) => h.runId));
      expect(uniqueRunIds.size).toBe(1);
      await handles[0]!.done;

      // 3. Alert webhook redirect blocking + Telegram token redaction in alert_deliveries
      engine.upsertTarget({
        name: "t",
        baseUrl: started.baseUrl,
        apiKeyRef: "sk-alert-test-123456",
        protocols: ["openai-chat"],
      });
      const tgToken = "123456789:ABCdefGHIjklMNOpqrsTUVwxyz";
      const mon = engine.createMonitor({
        name: "mon-alert-sec",
        targetName: "t",
        model: "gpt-5",
        protocol: "openai-chat",
        intervalSec: 60,
        preset: "smoke",
        enabled: true,
        consecutiveFailureThreshold: 1,
        webhooks: [
          {
            url: `https://api.telegram.org/bot${tgToken}/sendMessage`,
            format: "telegram",
          },
        ],
      });
      await dispatchMonitorAlerts({
        store: engine.store,
        monitor: mon,
        tick: {
          id: "tick_1",
          monitorId: mon.id,
          available: false,
          latencyMs: 50,
          errorCode: "HTTP_502",
          checkedAt: "2026-12-16T00:00:00.000Z",
        },
        consecutiveFailures: 1,
        blockPrivateNetwork: false,
        retryDelaysMs: [0],
        fetcher: (async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://169.254.169.254/latest/meta-data" },
          })) as unknown as typeof fetch,
      });
      const roDb = new Database(join(dir, "test.db"), { readonly: true });
      try {
        const deliveries = roDb
          .query(
            "SELECT webhook_url, status, last_error FROM alert_deliveries WHERE monitor_id = ?",
          )
          .all(mon.id) as Array<{
          webhook_url: string;
          status: string;
          last_error: string | null;
        }>;
        expect(deliveries.length).toBe(1);
        expect(deliveries[0]?.status).toBe("failed");
        expect(deliveries[0]?.last_error).toContain("redirect blocked");
        expect(deliveries[0]?.webhook_url).not.toContain(tgToken);

        // Verify monitor webhook URL is encrypted at rest in SQLite (R1-M5)
        const monRow = roDb
          .query("SELECT webhooks_json FROM monitors WHERE id = ?")
          .get(mon.id) as { webhooks_json: string };
        expect(monRow.webhooks_json).not.toContain(tgToken);
        expect(monRow.webhooks_json).toContain("enc:");
      } finally {
        roDb.close();
      }

      // Deleting the target disables the orphaned monitor and runMonitorTick skips it cleanly (R1-M4)
      expect(engine.deleteTarget("t")).toBe(true);
      const disabledTick = await engine.runMonitorTick(mon.id);
      expect(disabledTick).toBeNull();
    } finally {
      await engine.dispose();
      mock.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("INV-14: HTML & JUnit XML report generators neutralize XSS and XML injection payloads across all interpolated fields", () => {
    const xssPayloads = [
      `</script><img src=x onerror=alert(1)>`,
      `"><svg/onload=alert('xss')>`,
      `<!-- ]]> & <script>evil()</script> 'quoted'`,
    ];

    forAll(
      { name: "INV-14 HTML XSS & XML escaping", seed: 0x5014, trials: 100 },
      (rng) => {
        const attack = rng.pick(xssPayloads);
        const c = makeCase({
          caseId: `case_${attack}`,
          title: `title_${attack}`,
          model: `model_${attack}`,
          status: "failed",
          assertions: [
            {
              id: "LC-XSS-001",
              name: attack,
              passed: false,
              severity: "critical",
              message: attack,
            },
          ],
          diagnostics: [
            {
              stage: "protocol_parse",
              category: "HTTP_200_FAKE_ALIVE",
              owner: "relay_gateway",
              why: attack,
              remediation: attack,
              evidence: { raw: attack },
            },
          ],
        });
        const detail: RunDetail = {
          id: "run_xss",
          targetName: attack,
          preset: "smoke",
          models: [attack],
          protocols: ["openai-chat"],
          suites: ["protocol"],
          status: "failed",
          estimatedCostUsd: 0.01,
          budgetLimitUsd: 1,
          totalInputTokens: 10,
          totalOutputTokens: 5,
          caseTotal: 1,
          casePassed: 0,
          caseFailed: 1,
          caseWarned: 0,
          caseFlaky: 0,
          scorecard: computeScorecard([c], []),
          gatePassed: false,
          gateFailures: [attack],
          errorBreakdown: {},
          rubricId: "relay-production",
          rubricVersion: "1.0.0",
          traceMode: "compact",
          startedAt: "2026-12-16T00:00:00.000Z",
          createdAt: "2026-12-16T00:00:00.000Z",
          config: {
            models: [attack],
            protocols: ["openai-chat"],
            crossProtocolMatrix: false,
            drivers: ["raw"],
            preset: "smoke",
            concurrency: 1,
            budget: { maxUsd: 1, maxTokens: 10000, timeoutMs: 5000 },
          },
          cases: [c],
          fingerprintReports: [],
        };

        const trajectory: CaseTrajectoryArtifact = {
          runId: "run_xss",
          caseId: c.caseId,
          template: "repo-bugfix",
          driver: "raw",
          protocol: "openai-chat",
          model: attack,
          turns: [
            {
              stepIndex: 0,
              role: "assistant",
              content: attack,
              toolCalls: [
                {
                  id: "tc1",
                  name: attack,
                  argumentsRaw: "{}",
                  jsonValid: true,
                },
              ],
              toolResults: [
                { toolCallId: "tc1", toolName: attack, output: attack },
              ],
              durationMs: 10,
            },
          ],
          fileDiffs: [
            {
              path: attack,
              status: "modified",
              beforePreview: attack,
              afterPreview: attack,
            },
          ],
          verificationOutput: attack,
          objectivePassed: false,
          createdAt: "2026-12-16T00:00:00.000Z",
        };

        const html = formatReportHtml(detail, { artifacts: [trajectory] });
        expect(html).not.toContain("<img src=x onerror=alert(1)>");
        expect(html).not.toContain("<svg/onload=alert");
        expect(html).not.toContain("<script>evil()</script>");

        const xml = formatReportJunitXml(detail);
        expect(xml).not.toContain("<img src=x");
        expect(xml).not.toContain("<svg/onload");
        expect(xml).not.toContain("<script>evil()");
        expect(xml).toContain("classname=");
      },
    );
  });

  test("INV-15: AES-256-GCM secret storage guarantees round-trip identity, unique IVs, tamper rejection, and rejects short LLMCHECK_MASTER_KEY", () => {
    const dir = mkdtempSync(join(tmpdir(), "rp-inv15-"));
    const prevMaster = process.env.LLMCHECK_MASTER_KEY;
    delete process.env.LLMCHECK_MASTER_KEY;

    try {
      forAll(
        {
          name: "INV-15 AES-256-GCM round-trip & integrity",
          seed: 0x5015,
          trials: 150,
        },
        (rng) => {
          const plaintext = `sk-${rng.string(SECRET_CHARS, 10, 40)}`;
          const a = protectApiKeyRef(plaintext, dir);
          const b = protectApiKeyRef(plaintext, dir);

          expect(a.storedRef.startsWith("enc:")).toBe(true);
          expect(a.storedRef).not.toContain(plaintext);
          // Fresh random 12-byte IV every call
          expect(a.storedRef).not.toBe(b.storedRef);

          // Round-trip identity
          expect(resolveApiKeyRef(a.storedRef, dir)).toBe(plaintext);
          expect(resolveApiKeyRef(b.storedRef, dir)).toBe(plaintext);

          // Single hex-char tamper anywhere in IV, authTag, or ciphertext MUST fail decryption
          const parts = a.storedRef.split(":");
          const targetIdx = rng.pick([1, 2, 3]);
          const hex = parts[targetIdx]!;
          if (hex.length > 0) {
            const pos = rng.int(0, hex.length - 1);
            const origChar = hex[pos]!;
            const flipped = origChar === "0" ? "1" : "0";
            parts[targetIdx] =
              `${hex.slice(0, pos)}${flipped}${hex.slice(pos + 1)}`;
            const tampered = parts.join(":");
            expect(() => resolveApiKeyRef(tampered, dir)).toThrow();
          }

          // Non-hex garbage MUST be rejected strictly
          expect(() =>
            resolveApiKeyRef("enc:zzzzzzzzzzzzzzzzzzzzzzzz:00:00", dir),
          ).toThrow();
        },
      );

      // Short LLMCHECK_MASTER_KEY (1..7 chars) MUST throw instead of silently falling back to disk key
      for (const shortKey of ["a", "123", "1234567"]) {
        process.env.LLMCHECK_MASTER_KEY = shortKey;
        expect(() => protectApiKeyRef("sk-test-secret-12345", dir)).toThrow(
          /shorter than 8 characters/,
        );
      }
      delete process.env.LLMCHECK_MASTER_KEY;

      // R1-M1: AAD binding mismatch must reject decryption; caller-supplied enc:* must be rejected
      const aadProtected = protectApiKeyRef("sk-aad-bound-secret-999", dir, {
        aad: "target:alpha:apiKey",
      });
      expect(
        resolveApiKeyRef(aadProtected.storedRef, dir, {
          aad: "target:alpha:apiKey",
        }),
      ).toBe("sk-aad-bound-secret-999");
      expect(() =>
        resolveApiKeyRef(aadProtected.storedRef, dir, {
          aad: "target:beta:apiKey",
        }),
      ).toThrow();
      expect(() => protectApiKeyRef(aadProtected.storedRef, dir)).toThrow(
        /enc:\*/i,
      );
      expect(() =>
        resolveApiKeyRef(aadProtected.storedRef, dir, { allowEnc: false }),
      ).toThrow(/enc:\*/i);
    } finally {
      if (prevMaster === undefined) {
        delete process.env.LLMCHECK_MASTER_KEY;
      } else {
        process.env.LLMCHECK_MASTER_KEY = prevMaster;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function runChatRelay(
    fetch: (req: Request) => Response | Promise<Response>,
    suites: Array<"usage" | "protocol" | "stability">,
    stability?: StabilityOptions,
  ): Promise<RunDetail> {
    const dir = mkdtempSync(join(tmpdir(), "rp-live-regressions-"));
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "test.db") },
    });
    try {
      const handle = await engine.startRun({
        baseUrl: `${srv.url.origin}/v1`,
        apiKey: "sk-test-key",
        models: ["deepseek-flash"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "smoke",
        suites,
        stability,
        concurrency: 1,
        budget: { maxUsd: 1, maxTokens: 50_000, timeoutMs: 15_000 },
      });
      const summary = await handle.done;
      const detail = engine.getRun(summary.id);
      expect(detail).toBeDefined();
      return detail!;
    } finally {
      await engine.dispose();
      await srv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function sse(body: string, status = 200) {
    return new Response(body, {
      status,
      headers: { "content-type": "text/event-stream" },
    });
  }

  // Exercise both reasoning-heavy and answer-heavy completions. The reported
  // total includes reasoning even when the relay withholds the reasoning text.
  for (const exposure of ["visible", "hidden"]) {
    test.each([
      [3, 1],
      [1, 2],
    ] as const)(
      `BUG-2c: ${exposure} reasoning (×%i) reconciles with the answer (×%i) and exposes inflated usage`,
      async (reasoningRepeats, answerRepeats) => {
        const reasoningChain =
          "Let me carefully analyze each of the four architectural requirements step by step so the summary is concise, accurate, and covers redaction, streaming SSE validation, reasoning signature preservation, and budget circuit breakers. ".repeat(
            reasoningRepeats,
          );
        const visibleAnswer =
          "- Telemetry enforces secret redaction and deterministic SSE/tool-call validation.\n- Reasoning signatures and budget circuit breakers guard integrity and cost.".repeat(
            answerRepeats,
          );
        const thinking = exposure === "visible" ? reasoningChain : undefined;

        for (const multiplier of [1, 3]) {
          const reasoningTokens =
            Math.round(reasoningChain.length / 4) * multiplier;
          const outputTokens =
            reasoningTokens + Math.round(visibleAnswer.length / 4) * multiplier;
          const run = await runChatRelay(
            async (req) => {
              const body = (await req.json()) as {
                stream?: boolean;
                messages: Array<{ content: string }>;
              };
              const inputTokens = Math.max(
                20,
                Math.round(body.messages[0]!.content.length / 4),
              );
              const usage = {
                prompt_tokens: inputTokens,
                completion_tokens: outputTokens,
                total_tokens: inputTokens + outputTokens,
                completion_tokens_details: {
                  reasoning_tokens: reasoningTokens,
                },
              };
              const model = "deepseek-flash";
              if (!body.stream) {
                return Response.json({
                  id: "chatcmpl-reason-ns",
                  model,
                  choices: [
                    {
                      index: 0,
                      message: {
                        role: "assistant",
                        reasoning_content: thinking,
                        content: visibleAnswer,
                      },
                      finish_reason: "stop",
                    },
                  ],
                  usage,
                });
              }
              const base = { id: "chatcmpl-reason-s", model };
              const frames = [
                {
                  ...base,
                  choices: [
                    { index: 0, delta: { reasoning_content: thinking } },
                  ],
                },
                {
                  ...base,
                  choices: [
                    {
                      index: 0,
                      delta: { content: visibleAnswer },
                      finish_reason: "stop",
                    },
                  ],
                  usage,
                },
              ];
              return sse(
                frames
                  .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
                  .join("") + "data: [DONE]\n\n",
              );
            },
            ["usage"],
          );
          const recon = run.cases.find((c) =>
            c.caseId.endsWith(".reconciliation"),
          );
          expect(recon?.usageAudit?.reported).toMatchObject({
            outputTokens,
            reasoningTokens,
          });
          expect(recon?.status).toBe(multiplier === 1 ? "passed" : "failed");
          expect(
            recon?.assertions.find((a) => a.id === "no_token_inflation")
              ?.passed,
          ).toBe(multiplier === 1);
        }
      },
    );
  }

  const completeStream =
    'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}],"usage":{"completion_tokens":1}}\n\ndata: [DONE]\n\n';
  const error = { error: { message: "Bad Gateway" } };
  const stability = {
    concurrency: 2,
    requestsPerWave: 2,
    waves: 1,
    maxP95TtftMs: 5000,
  };
  for (const format of ["JSON", "SSE"]) {
    test.each([502, 401, 200])(
      `BUG-4 & BUG-5: ${format} failure at HTTP %i fails streaming checks and leaves the P95 SLA without samples`,
      async (status) => {
        const run = await runChatRelay(
          () => {
            if (format === "JSON") return Response.json(error, { status });
            // A valid-looking stream cannot override HTTP failure. Conversely,
            // a later error invalidates earlier output even on a 200 response.
            if (status !== 200) return sse(completeStream, status);
            return sse(
              'data: {"choices":[{"index":0,"delta":{"content":"Partial"}}]}\n\n' +
                `data: ${JSON.stringify(error)}\n\n`,
            );
          },
          ["protocol", "stability"],
          stability,
        );
        expect(run.ttftDistribution).toBeUndefined();
        expect(run.ttfcDistribution).toBeUndefined();

        const streamCase = run.cases.find((c) =>
          c.caseId.endsWith(".streaming"),
        );
        expect(streamCase?.status).toBe("failed");
        for (const id of [
          "sse_content_type",
          "sse_lifecycle",
          "stream_non_empty_text",
          "utf8_integrity",
          "anti_fake_streaming",
          "stream_smoothness",
          "stream_usage",
        ]) {
          expect(streamCase?.assertions.find((a) => a.id === id)?.passed).toBe(
            false,
          );
        }

        const stabCase = run.cases.find((c) => c.suiteId === "stability");
        expect(stabCase?.metrics).toMatchObject({
          statusCounts: { [status]: stability.requestsPerWave },
          okCount: 0,
          ttftDistribution: { count: 0 },
        });
        const p95 = stabCase?.assertions.find((a) => a.id === "p95_ttft_sla");
        expect(p95?.passed).toBe(false);
        expect(p95?.message).not.toContain("n/ams");
        expect(p95?.actual).not.toContain("n/ams");
      },
    );
  }

  test.each([1, 3])(
    "BUG-5: the P95 SLA excludes errors in a mixed batch with %i successes",
    async (successes) => {
      let remaining = successes;
      const run = await runChatRelay(
        () =>
          remaining-- > 0
            ? sse(completeStream)
            : Response.json(error, { status: 502 }),
        ["stability"],
        { ...stability, requestsPerWave: successes + 1 },
      );
      const stabCase = run.cases.find((c) => c.suiteId === "stability");
      expect(stabCase?.metrics).toMatchObject({
        totalCount: successes + 1,
        okCount: successes,
        ttftDistribution: { count: successes },
      });
      expect(
        stabCase?.assertions.find((a) => a.id === "p95_ttft_sla")?.passed,
      ).toBe(true);
    },
  );
});

test("Verified cache rates agree across scoring and summary, excluding fake hits and judge tokens", () => {
  forAll({ seed: 0x511cc53, trials: 100 }, (rng) => {
    const good = rng.int(1, 999);
    const fake = rng.int(1, 999);
    const retries = rng.int(1000, 2000);
    const judge = rng.int(1, 500);
    const cases = rng.shuffle(
      [false, true].map((suspect) =>
        makeCase({
          caseId: suspect ? "suspect" : "good",
          status: suspect ? "failed" : "passed",
          usage: {
            inputTokens: 1000,
            cacheReadInputTokens: suspect ? fake : good,
          },
          usageAudit: {
            reported: {},
            estimatedLocalInputTokens: 1000,
            estimatedLocalOutputTokens: 1,
            anomalies: suspect
              ? ["Suspected fabricated cache_read tokens"]
              : ["fake streaming"],
            cacheSpeedupRatio: suspect ? 11 : 2,
            cacheReadObserved: true,
          },
        }),
      ),
    );
    const summaryMetrics = computeRunSummaryMetrics(
      cases,
      {
        totalInputTokens: 2000 + retries + judge,
        totalOutputTokens: 10,
        totalTokens: 2010 + retries + judge,
        localEstimatedCostUsd: 0,
        fallbackPricingModels: [],
        estimatedCostUsd: 0,
        budgetLimitUsd: 1,
        exceeded: false,
      },
      { costUsd: 0, inputTokens: judge, outputTokens: 0 },
    );
    const global = extractEvaluationMetrics({ cases, summaryMetrics });
    const hit = Math.round((1000 * good) / (2000 + retries)) / 10;
    expect(summaryMetrics.economics).toMatchObject({
      totalCacheReadTokens: good + fake,
      cacheHitRatePct: hit,
      cacheSpeedupRatio: 2,
    });
    expect(global["cache.hitRatePct"]).toBe(hit);
    expect(global["cache.savingsPct"]).toBe(
      summaryMetrics.economics.cacheSavingsPct,
    );
    expect(global["cache.speedupRatio"]).toBe(2);
    for (const caseId of ["good", "suspect"]) {
      const scoped = extractEvaluationMetrics({
        cases,
        summaryMetrics,
        scope: { caseId },
      });
      expect(scoped["cache.hitRatePct"]).toBe(
        caseId === "good" ? good / 10 : 0,
      );
      expect(scoped["cache.speedupRatio"]).toBe(
        caseId === "good" ? 2 : undefined,
      );
    }
  });
});

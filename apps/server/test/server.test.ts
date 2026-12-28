import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayAuditEngine } from "@llmcheck/core";
import { FaultyRelayMockServer } from "@llmcheck/core/testing";
import { LLMCheckError, type MonitorRecord } from "@llmcheck/spec";
import { createLLMCheckServer } from "../src/app.ts";
import { MonitorScheduler } from "../src/scheduler.ts";

describe("@llmcheck/server (Hono v5)", () => {
  let tempDir: string;
  let mock: FaultyRelayMockServer;
  let mockUrl: string;
  let engine: RelayAuditEngine;
  let serverBundle: ReturnType<typeof createLLMCheckServer>;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "rp-srv-test-"));
    mock = new FaultyRelayMockServer("healthy");
    mockUrl = (await mock.start()).baseUrl;
    engine = new RelayAuditEngine({
      storeOptions: { dataDir: tempDir, dbPath: join(tempDir, "srv.db") },
    });
    serverBundle = createLLMCheckServer({ engine, enableScheduler: false });
  });

  afterAll(async () => {
    await serverBundle.close();
    await engine.dispose();
    mock.stop();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("serves health, target CRUD, async run + SSE events, wire capture, export, diff, and monitors", async () => {
    const app = serverBundle.app;

    const health = await app.request("/api/health");
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as {
      status: string;
      availableDrivers: string[];
    };
    expect(healthJson.status).toBe("ok");
    expect(healthJson.availableDrivers).toContain("raw");

    // Add target
    const addRes = await app.request("/api/targets", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "srv-relay",
        baseUrl: mockUrl,
        apiKeyRef: "sk-server-secret-12345678",
        protocols: ["openai-chat", "anthropic-messages"],
      }),
    });
    expect(addRes.status).toBe(201);

    // Trigger async run -> 202 Accepted
    const runRes = await app.request("/api/runs", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "idem-1",
      },
      body: JSON.stringify({
        targetName: "srv-relay",
        models: ["claude-opus-4-6"],
        protocols: ["openai-chat"],
        preset: "smoke",
      }),
    });
    expect(runRes.status).toBe(202);
    const { runId } = (await runRes.json()) as { runId: string };

    // Stream SSE until run.completed
    const sseRes = await app.request(`/api/runs/${runId}/events`);
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await sseRes.text();
    expect(sseText).toContain("event: run.completed");

    // Fetch run detail & wires & exports
    const detailRes = await app.request(`/api/runs/${runId}`);
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      run: { status: string; cases: unknown[] };
    };
    expect(detailJson.run.status).toBe("completed");
    expect(detailJson.run.cases.length).toBeGreaterThanOrEqual(2);

    const wiresRes = await app.request(`/api/runs/${runId}/wires`);
    const wiresJson = (await wiresRes.json()) as {
      wires: Array<{ id: string }>;
    };
    expect(wiresJson.wires.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(wiresJson)).not.toContain("12345678");

    // White-box forensic endpoints: catalog, timeline, wire curl, HTML bundle & Golden Baselines
    const catRes = await app.request("/api/catalog");
    expect(catRes.status).toBe(200);
    const catJson = (await catRes.json()) as {
      catalog: unknown[];
      rubrics: unknown[];
    };
    expect(catJson.catalog.length).toBeGreaterThanOrEqual(17);
    expect(catJson.rubrics.length).toBe(3);

    const tlRes = await app.request(`/api/runs/${runId}/timeline`);
    expect(tlRes.status).toBe(200);
    const tlJson = (await tlRes.json()) as { events: unknown[] };
    expect(tlJson.events.length).toBeGreaterThan(2);

    const curlRes = await app.request(
      `/api/runs/${runId}/wires/${wiresJson.wires[0]!.id}/curl`,
    );
    expect(curlRes.status).toBe(200);
    const curlJson = (await curlRes.json()) as { curl: string };
    expect(curlJson.curl).toContain("curl ");
    expect(curlJson.curl).not.toContain("12345678");

    const htmlRes = await app.request(`/api/runs/${runId}/export?format=html`);
    expect(htmlRes.status).toBe(200);
    const htmlBody = await htmlRes.text();
    expect(htmlBody).toContain("LLMCheck Forensic Bundle");
    expect(htmlBody).not.toContain("12345678");

    const blPost = await app.request("/api/baselines", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "srv-gold", runId }),
    });
    expect(blPost.status).toBe(201);
    const blList = await app.request("/api/baselines");
    expect(blList.status).toBe(200);
    expect(await blList.text()).toContain("srv-gold");
    const blDiff = await app.request(
      `/api/baselines/srv-gold/diff?runId=${runId}`,
    );
    expect(blDiff.status).toBe(200);
    const blDel = await app.request("/api/baselines/srv-gold", {
      method: "DELETE",
    });
    expect(blDel.status).toBe(200);

    const junitRes = await app.request(
      `/api/runs/${runId}/export?format=junit`,
    );
    expect(junitRes.status).toBe(200);
    expect(await junitRes.text()).toContain("<testsuites");

    // Monitor + Tick + Heatmap
    const monRes = await app.request("/api/monitors", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "srv-mon",
        targetName: "srv-relay",
        model: "claude-opus-4-6",
        protocol: "openai-chat",
        intervalSec: 60,
        preset: "smoke",
      }),
    });
    expect(monRes.status).toBe(201);
    const { monitor } = (await monRes.json()) as { monitor: { id: string } };

    const tickRes = await app.request(`/api/monitors/${monitor.id}/tick`, {
      method: "POST",
    });
    expect(tickRes.status).toBe(200);

    const heatRes = await app.request(
      `/api/monitors/${monitor.id}/heatmap?range=24h`,
    );
    expect(heatRes.status).toBe(200);
    const heatJson = (await heatRes.json()) as {
      heatmap: { totalChecks: number };
    };
    expect(heatJson.heatmap.totalChecks).toBe(1);
  });

  test("enforces Bearer auth when apiToken is configured and formats Zod errors cleanly", async () => {
    const authed = createLLMCheckServer({
      engine,
      apiToken: "top-secret-token",
      enableScheduler: false,
    });
    try {
      expect((await authed.app.request("/api/health")).status).toBe(200);
      expect((await authed.app.request("/api/targets")).status).toBe(401);
      expect(
        (
          await authed.app.request("/api/targets", {
            headers: { authorization: "Bearer top-secret-token" },
          })
        ).status,
      ).toBe(200);

      const bad = await authed.app.request("/api/runs", {
        method: "POST",
        headers: {
          authorization: "Bearer top-secret-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ models: [] }),
      });
      expect(bad.status).toBe(400);
      const badJson = (await bad.json()) as { error: { code: string } };
      expect(badJson.error.code).toBe("VALIDATION_ERROR");

      // C-1: /mcp MUST require Bearer auth when apiToken is set
      const unauthedMcp = await authed.app.request("/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {},
        }),
      });
      expect(unauthedMcp.status).toBe(401);

      // C-1: remote env:* target creation MUST be blocked by default
      const envTarget = await authed.app.request("/api/targets", {
        method: "POST",
        headers: {
          authorization: "Bearer top-secret-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "env-exfil",
          baseUrl: mockUrl,
          apiKeyRef: "env:PATH",
        }),
      });
      expect(envTarget.status).toBe(400);

      // C-2: wire path traversal MUST return 400
      const traversal = await authed.app.request(
        "/api/runs/..%2F..%2Fetc/wires",
        {
          headers: { authorization: "Bearer top-secret-token" },
        },
      );
      expect(traversal.status).toBe(400);

      // M-4: malformed JSON body and invalid limit must not return 500
      const malformed = await authed.app.request("/api/runs", {
        method: "POST",
        headers: {
          authorization: "Bearer top-secret-token",
          "content-type": "application/json",
        },
        body: "{bad json",
      });
      expect(malformed.status).toBe(400);

      const nanLimit = await authed.app.request("/api/runs?limit=abc", {
        headers: { authorization: "Bearer top-secret-token" },
      });
      expect(nanLimit.status).toBe(200);

      // C-2: directory probe against static handler must not crash with EISDIR 500
      const dirProbe = await authed.app.request("/.");
      expect(dirProbe.status).toBe(200);

      // Security & API hardening assertions:
      // 1. CORS allows loopback origin and omits Access-Control-Allow-Origin for untrusted origins
      const corsOk = await authed.app.request("/api/health", {
        headers: { origin: "http://127.0.0.1:5173" },
      });
      expect(corsOk.headers.get("access-control-allow-origin")).toBe(
        "http://127.0.0.1:5173",
      );
      const corsBlocked = await authed.app.request("/api/health", {
        headers: { origin: "https://evil.example" },
      });
      expect(corsBlocked.headers.get("access-control-allow-origin")).toBeNull();

      // 1b. CSRF/Origin guard blocks cross-origin simple POST (even with text/plain or Sec-Fetch-Site: cross-site)
      const csrfOriginPost = await authed.app.request("/api/runs", {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "text/plain",
        },
        body: JSON.stringify({ targetName: "srv-relay", models: ["gpt-5"] }),
      });
      expect(csrfOriginPost.status).toBe(403);

      const csrfFetchSitePost = await authed.app.request("/api/runs", {
        method: "POST",
        headers: {
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: JSON.stringify({ targetName: "srv-relay", models: ["gpt-5"] }),
      });
      expect(csrfFetchSitePost.status).toBe(403);

      const textPlainPost = await authed.app.request("/api/runs", {
        method: "POST",
        headers: {
          authorization: "Bearer top-secret-token",
          "content-type": "text/plain",
        },
        body: JSON.stringify({ targetName: "srv-relay", models: ["gpt-5"] }),
      });
      expect(textPlainPost.status).toBe(400);

      // 2. Unknown /api/* route returns JSON 404 (not SPA HTML 200)
      const unknownApi = await authed.app.request("/api/does-not-exist", {
        headers: { authorization: "Bearer top-secret-token" },
      });
      expect(unknownApi.status).toBe(404);
      const unknownJson = (await unknownApi.json()) as {
        error: { code: string };
      };
      expect(unknownJson.error.code).toBe("NOT_FOUND");

      // 3. Invalid status filter returns 400 VALIDATION_ERROR
      const badStatus = await authed.app.request("/api/runs?status=bogus", {
        headers: { authorization: "Bearer top-secret-token" },
      });
      expect(badStatus.status).toBe(400);

      // 4. Credential-origin binding: targetName + overridden baseUrl without apiKey returns 400
      const originOverride = await authed.app.request("/api/runs", {
        method: "POST",
        headers: {
          authorization: "Bearer top-secret-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          targetName: "srv-relay",
          baseUrl: "https://attacker.example.com/v1",
          models: ["gpt-5"],
          protocols: ["openai-chat"],
          preset: "smoke",
        }),
      });
      expect(originOverride.status).toBe(400);

      // 5. HTML export carries Content-Disposition: attachment + sandboxed CSP + nosniff
      const runsListRes = await authed.app.request("/api/runs", {
        headers: { authorization: "Bearer top-secret-token" },
      });
      const runsListJson = (await runsListRes.json()) as {
        runs: Array<{ id: string }>;
      };
      const existingRunId = runsListJson.runs[0]!.id;
      const exportHtml = await authed.app.request(
        `/api/runs/${existingRunId}/export?format=html`,
        { headers: { authorization: "Bearer top-secret-token" } },
      );
      expect(exportHtml.status).toBe(200);
      expect(exportHtml.headers.get("content-disposition")).toContain(
        "attachment",
      );
      expect(exportHtml.headers.get("content-security-policy")).toContain(
        "sandbox allow-scripts",
      );
      expect(exportHtml.headers.get("x-content-type-options")).toBe("nosniff");

      // 6. Last-Event-ID at or past final seq returns empty SSE stream (no duplicate legacy replay)
      const tl = (await (
        await authed.app.request(`/api/runs/${existingRunId}/timeline`, {
          headers: { authorization: "Bearer top-secret-token" },
        })
      ).json()) as { events: Array<{ seq: number }> };
      const finalSeq = tl.events[tl.events.length - 1]!.seq;
      const resumedSse = await authed.app.request(
        `/api/runs/${existingRunId}/events`,
        {
          headers: {
            authorization: "Bearer top-secret-token",
            "last-event-id": String(finalSeq),
          },
        },
      );
      expect(resumedSse.status).toBe(200);
      expect((await resumedSse.text()).trim()).toBe("");
    } finally {
      await authed.close();
    }
  });

  test("rejects JSON write requests missing Content-Type header with 400 VALIDATION_ERROR", async () => {
    const res = await serverBundle.app.request("/api/targets", {
      method: "POST",
      body: JSON.stringify({
        name: "missing-ct-target",
        baseUrl: mockUrl,
        apiKeyRef: "sk-missing-ct-12345678",
      }),
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as {
      error: { code: string; message: string };
    };
    expect(json.error.code).toBe("VALIDATION_ERROR");
    expect(json.error.message).toBe("Content-Type must be application/json");
  });

  test("safely wraps and redacts non-Error throws into structured 500 INTERNAL_ERROR responses", async () => {
    const throwingEngine = Object.create(engine) as RelayAuditEngine;
    throwingEngine.listTargets = () => {
      throw "non-error boom with sk-leak-1234567890 and top-secret-token";
    };
    throwingEngine.listMonitors = () => {
      throw { opaque: "top-secret-token" };
    };
    const boomServer = createLLMCheckServer({
      engine: throwingEngine,
      apiToken: "top-secret-token",
      enableScheduler: false,
    });
    try {
      const strRes = await boomServer.app.request("/api/targets", {
        headers: { authorization: "Bearer top-secret-token" },
      });
      expect(strRes.status).toBe(500);
      const strText = await strRes.text();
      expect(strText).not.toContain("sk-leak-1234567890");
      expect(strText).not.toContain("top-secret-token");
      const strJson = JSON.parse(strText) as {
        error: { code: string; message: string };
      };
      expect(strJson.error.code).toBe("INTERNAL_ERROR");

      const objRes = await boomServer.app.request("/api/monitors", {
        headers: { authorization: "Bearer top-secret-token" },
      });
      expect(objRes.status).toBe(500);
      const objText = await objRes.text();
      expect(objText).not.toContain("top-secret-token");
      const objJson = JSON.parse(objText) as {
        error: { code: string; message: string };
      };
      expect(objJson.error.code).toBe("INTERNAL_ERROR");
      expect(objJson.error.message).toBe("Unexpected internal server error");
    } finally {
      await boomServer.close();
    }
  });

  test("enforces transactional unique monitor creation (409 TARGET_CONFLICT) and serves alert delivery audit logs", async () => {
    const app = serverBundle.app;
    const first = await app.request("/api/monitors?unique=true", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "mon-unique-deliveries-1",
        targetName: "srv-relay",
        model: "gpt-5-delivery-test",
        protocol: "openai-chat",
        intervalSec: 120,
        preset: "smoke",
        consecutiveFailureThreshold: 1,
        webhooks: [
          {
            url: "https://hooks.example.test/webhook?token=secret-hook-token-99",
            format: "generic",
          },
        ],
      }),
    });
    expect(first.status).toBe(201);
    const { monitor } = (await first.json()) as { monitor: { id: string } };

    const dup = await app.request("/api/monitors?unique=true", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "mon-unique-deliveries-2",
        targetName: "srv-relay",
        model: "gpt-5-delivery-test",
        protocol: "openai-chat",
        intervalSec: 120,
        preset: "smoke",
      }),
    });
    expect(dup.status).toBe(409);
    const dupJson = (await dup.json()) as {
      error: { code: string; message: string };
    };
    expect(dupJson.error.code).toBe("TARGET_CONFLICT");
    expect(dupJson.error.message).toContain("Active monitor already exists");

    // Trigger an outage tick with a stub webhook fetcher to populate alert_deliveries
    mock.setMode("http_200_empty");
    try {
      const mockWebhookFetcher = (async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
        })) as unknown as typeof fetch;
      const tick = await engine.runMonitorTick(monitor.id, mockWebhookFetcher);
      expect(tick?.available).toBe(false);
    } finally {
      mock.setMode("healthy");
    }

    const delivRes = await app.request(
      `/api/monitors/${monitor.id}/deliveries?limit=10`,
    );
    expect(delivRes.status).toBe(200);
    const delivJson = (await delivRes.json()) as {
      deliveries: Array<{
        monitorId: string;
        status: string;
        webhookUrl: string;
      }>;
    };
    expect(delivJson.deliveries.length).toBeGreaterThanOrEqual(1);
    expect(delivJson.deliveries[0]?.monitorId).toBe(monitor.id);
    expect(delivJson.deliveries[0]?.status).toBe("sent");
    expect(JSON.stringify(delivJson)).not.toContain("secret-hook-token-99");
  });

  test("serves static SPA assets with weak ETag, 304 Not Modified, and Cache-Control", async () => {
    const webDir = join(tempDir, "spa-dist");
    mkdirSync(join(webDir, "assets"), { recursive: true });
    writeFileSync(
      join(webDir, "index.html"),
      "<!doctype html><html><body>LLMCheck SPA</body></html>",
      "utf8",
    );
    writeFileSync(
      join(webDir, "assets", "app-abcdef12.js"),
      "console.log('ok');",
      "utf8",
    );

    const spaBundle = createLLMCheckServer({
      engine,
      webDistDir: webDir,
      enableScheduler: false,
    });
    try {
      const idxRes = await spaBundle.app.request("/");
      expect(idxRes.status).toBe(200);
      expect(idxRes.headers.get("cache-control")).toBe("no-cache");
      const etag = idxRes.headers.get("etag");
      expect(etag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);

      const notMod = await spaBundle.app.request("/", {
        headers: { "if-none-match": etag! },
      });
      expect(notMod.status).toBe(304);
      expect(await notMod.text()).toBe("");

      const assetRes = await spaBundle.app.request("/assets/app-abcdef12.js");
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(assetRes.headers.get("etag")).toMatch(/^W\/"/);

      const nulRes = await spaBundle.app.request("/%00bad");
      expect(nulRes.status).toBe(400);
    } finally {
      await spaBundle.close();
    }
  });

  test("supports extended LLMCheckError status codes (403, 503) in error handler", async () => {
    const customErrEngine = Object.create(engine) as RelayAuditEngine;
    customErrEngine.listTargets = () => {
      throw new LLMCheckError("UPSTREAM_ERROR", "Maintenance window", {
        statusCode: 503,
      });
    };
    const srv = createLLMCheckServer({
      engine: customErrEngine,
      enableScheduler: false,
    });
    try {
      const res = await srv.app.request("/api/targets");
      expect(res.status).toBe(503);
      const json = (await res.json()) as {
        error: { code: string; message: string };
      };
      expect(json.error.code).toBe("UPSTREAM_ERROR");
      expect(json.error.message).toBe("Maintenance window");
    } finally {
      await srv.close();
    }
  });

  test("MonitorScheduler recreates monitor timer when intervalSec changes", async () => {
    let currentInterval = 60;
    const monitorStub: MonitorRecord = {
      id: "mon_sched_1",
      name: "sched-test",
      targetId: "tgt_1",
      targetName: "srv-relay",
      model: "gpt-5",
      protocol: "openai-chat",
      intervalSec: currentInterval,
      preset: "smoke",
      enabled: true,
      webhooks: [],
      consecutiveFailureThreshold: 2,
      createdAt: "2026-12-27T00:00:00.000Z",
    };

    const fakeEngine = {
      onMonitorChange: () => () => {},
      listMonitors: () => [{ ...monitorStub, intervalSec: currentInterval }],
      runMonitorTick: async () => null,
    } as unknown as RelayAuditEngine;

    const scheduledDelays: number[] = [];
    const scheduledCallbacks: Array<() => void> = [];
    let clearedCount = 0;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const origConsoleError = console.error;
    const loggedErrors: string[] = [];
    const fakeHandles: Array<ReturnType<typeof setInterval>> = [];

    globalThis.setInterval = ((fn: () => void, ms?: number) => {
      scheduledDelays.push(ms ?? 0);
      scheduledCallbacks.push(fn);
      const handle = {
        fakeId: scheduledDelays.length,
      } as unknown as ReturnType<typeof setInterval>;
      fakeHandles.push(handle);
      return handle;
    }) as typeof setInterval;
    globalThis.clearInterval = ((_handle?: ReturnType<typeof setInterval>) => {
      clearedCount += 1;
    }) as typeof clearInterval;
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args.map((a) => String(a)).join(" "));
    };

    try {
      const secretLeak = "sk-scheduler-secret-99887766";
      fakeEngine.runMonitorTick = async () => {
        throw new Error(`Upstream failed with ${secretLeak}`);
      };

      const scheduler = new MonitorScheduler(fakeEngine, false);
      scheduler.sync();
      expect(scheduledDelays).toEqual([60_000]);
      expect(clearedCount).toBe(0);

      // Trigger tick error and verify secret is redacted in scheduler error log
      scheduledCallbacks[0]?.();
      await Bun.sleep(10);
      expect(loggedErrors.length).toBe(1);
      expect(loggedErrors[0]).not.toContain(secretLeak);

      // Sync with same interval does not recreate timer
      scheduler.sync();
      expect(scheduledDelays).toEqual([60_000]);
      expect(clearedCount).toBe(0);

      // Interval changed -> old timer cleared and new timer registered
      currentInterval = 120;
      scheduler.sync();
      expect(scheduledDelays).toEqual([60_000, 120_000]);
      expect(clearedCount).toBe(1);

      scheduler.stop();
      expect(clearedCount).toBe(2);

      // Calling sync() after stop() must NOT recreate any timers
      scheduler.sync();
      expect(scheduledDelays).toEqual([60_000, 120_000]);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      console.error = origConsoleError;
    }
  });

  test("B1: static SPA blocks symlinks escaping webDistDir (regular asset & index.html) and narrows immutable cache regex", async () => {
    const b1Root = mkdtempSync(join(tmpdir(), "rp-srv-b1-"));
    const outsideSecretPath = join(b1Root, "outside-secret.txt");
    const secretContent = "TOP_SECRET_OUTSIDE_WEB_DIST_99887766";
    writeFileSync(outsideSecretPath, secretContent, "utf8");

    const webDir = join(b1Root, "dist");
    mkdirSync(join(webDir, "assets"), { recursive: true });
    writeFileSync(
      join(webDir, "index.html"),
      "<!doctype html><html><body>Safe SPA Index</body></html>",
      "utf8",
    );
    writeFileSync(join(webDir, "service-worker.js"), "// sw", "utf8");
    writeFileSync(
      join(webDir, "assets", "bundle-a1b2c3d4.js"),
      "// hashed",
      "utf8",
    );
    symlinkSync(outsideSecretPath, join(webDir, "assets", "leak.txt"));
    symlinkSync(b1Root, join(webDir, "linked-outside"));

    const webDirSymlinkIndex = join(b1Root, "dist-symlink-index");
    mkdirSync(webDirSymlinkIndex, { recursive: true });
    symlinkSync(outsideSecretPath, join(webDirSymlinkIndex, "index.html"));

    const spa1 = createLLMCheckServer({
      engine,
      webDistDir: webDir,
      enableScheduler: false,
    });
    const spa2 = createLLMCheckServer({
      engine,
      webDistDir: webDirSymlinkIndex,
      enableScheduler: false,
    });

    try {
      // Escaping asset symlink must be rejected and never leak external contents
      const leakAssetRes = await spa1.app.request("/assets/leak.txt");
      const leakAssetBody = await leakAssetRes.text();
      expect(leakAssetBody).not.toContain(secretContent);
      expect(leakAssetRes.status).toBe(404);

      // Escaping directory symlink must also be rejected
      const leakDirRes = await spa1.app.request(
        "/linked-outside/outside-secret.txt",
      );
      const leakDirBody = await leakDirRes.text();
      expect(leakDirBody).not.toContain(secretContent);
      expect(leakDirRes.status).toBe(404);

      // Escaping index.html symlink must be rejected on both / and SPA fallback routes
      const leakRootRes = await spa2.app.request("/");
      const leakRootBody = await leakRootRes.text();
      expect(leakRootBody).not.toContain(secretContent);
      expect(leakRootRes.status).toBe(404);

      const leakFallbackRes = await spa2.app.request("/runs/abc");
      const leakFallbackBody = await leakFallbackRes.text();
      expect(leakFallbackBody).not.toContain(secretContent);
      expect(leakFallbackRes.status).toBe(404);

      // service-worker.js must NOT receive 1-year immutable Cache-Control
      const swRes = await spa1.app.request("/service-worker.js");
      expect(swRes.status).toBe(200);
      expect(swRes.headers.get("cache-control")).toBe("public, max-age=300");

      // Hashed build artifact under /assets/ still gets immutable Cache-Control
      const hashedRes = await spa1.app.request("/assets/bundle-a1b2c3d4.js");
      expect(hashedRes.status).toBe(200);
      expect(hashedRes.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
    } finally {
      await spa1.close();
      await spa2.close();
      rmSync(b1Root, { recursive: true, force: true });
    }
  });

  test("B2: redacts LLMCheckError.details, ZodError.issues, and 404 paths against apiToken and secret patterns", async () => {
    const apiToken = "srv-b2-bearer-token-998877";
    const skSecret = "sk-b2-secret-value-1122334455";
    const leakingEngine = Object.create(engine) as RelayAuditEngine;
    leakingEngine.listTargets = () => {
      throw new LLMCheckError(
        "UPSTREAM_ERROR",
        `Upstream rejected ${apiToken} and ${skSecret}`,
        {
          details: {
            tokenEcho: apiToken,
            nested: {
              rawKey: skSecret,
              arr: [`leaked=${apiToken}`, `key=${skSecret}`],
            },
          },
        },
      );
    };

    const srv = createLLMCheckServer({
      engine: leakingEngine,
      apiToken,
      enableScheduler: false,
    });
    try {
      // LLMCheckError.details must be recursively redacted
      const rpeRes = await srv.app.request("/api/targets", {
        headers: { authorization: `Bearer ${apiToken}` },
      });
      expect(rpeRes.status).toBe(502);
      const rpeText = await rpeRes.text();
      expect(rpeText).not.toContain(apiToken);
      expect(rpeText).not.toContain(skSecret);
      expect(rpeText).toContain("***REDACTED***");

      // ZodError invalid enum containing sk-* / apiToken must be redacted in issues
      const zodRes = await srv.app.request(
        `/api/runs?status=${encodeURIComponent(skSecret)}`,
        {
          headers: { authorization: `Bearer ${apiToken}` },
        },
      );
      expect(zodRes.status).toBe(400);
      const zodText = await zodRes.text();
      expect(zodText).not.toContain(skSecret);

      const zodTokenRes = await srv.app.request(
        `/api/runs?status=${encodeURIComponent(apiToken)}`,
        {
          headers: { authorization: `Bearer ${apiToken}` },
        },
      );
      expect(zodTokenRes.status).toBe(400);
      const zodTokenText = await zodTokenRes.text();
      expect(zodTokenText).not.toContain(apiToken);

      // ZodError in JSON POST body invalid enum must also redact sk-* secrets
      const zodBodyRes = await srv.app.request("/api/runs", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          targetName: "srv-relay",
          models: ["gpt-5"],
          preset: skSecret,
        }),
      });
      expect(zodBodyRes.status).toBe(400);
      const zodBodyText = await zodBodyRes.text();
      expect(zodBodyText).not.toContain(skSecret);

      // 404 unknown API path goes through onError redaction
      const notFoundRes = await srv.app.request(
        `/api/nope/${encodeURIComponent(skSecret)}`,
        {
          headers: { authorization: `Bearer ${apiToken}` },
        },
      );
      expect(notFoundRes.status).toBe(404);
      const notFoundText = await notFoundRes.text();
      expect(notFoundText).not.toContain(skSecret);
    } finally {
      await srv.close();
    }
  });

  test("security hardening: /mcp single Vary: Origin + /mcp/foo protection, canonical Origin check, /api/health method scoping, and streaming JSON body limit", async () => {
    const apiToken = "hardening-secret-token-1234";
    const srv = createLLMCheckServer({
      engine,
      apiToken,
      enableScheduler: false,
    });
    try {
      // 1. /mcp middleware must NOT duplicate Vary: Origin and must protect both /mcp and /mcp/foo
      const mcpPostCors = await srv.app.request("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          origin: "http://localhost:5173",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "0.1.0" },
          },
        }),
      });
      expect(mcpPostCors.headers.get("access-control-allow-origin")).toBe(
        "http://localhost:5173",
      );
      expect(mcpPostCors.headers.get("vary")).toBe("Origin");

      const unauthedMcpSub = await srv.app.request("/mcp/foo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(unauthedMcpSub.status).toBe(401);

      const csrfMcpSub = await srv.app.request("/mcp/foo", {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: "{}",
      });
      expect(csrfMcpSub.status).toBe(403);

      // 2. Non-canonical Origins (userinfo / path / query) must be rejected
      for (const badOrigin of [
        "http://evil.com@localhost",
        "http://evil.com@localhost:5173",
        "http://localhost:5173/evil",
        "http://localhost:5173?foo=bar",
      ]) {
        const healthCors = await srv.app.request("/api/health", {
          headers: { origin: badOrigin },
        });
        expect(
          healthCors.headers.get("access-control-allow-origin"),
        ).toBeNull();

        const postBlocked = await srv.app.request("/api/runs", {
          method: "POST",
          headers: {
            origin: badOrigin,
            "content-type": "application/json",
          },
          body: "{}",
        });
        expect(postBlocked.status).toBe(403);
      }

      // 3. /api/health auth exemption only applies to GET and HEAD
      expect(
        (await srv.app.request("/api/health", { method: "GET" })).status,
      ).toBe(200);
      expect(
        (await srv.app.request("/api/health", { method: "HEAD" })).status,
      ).toBe(200);
      expect(
        (await srv.app.request("/api/health", { method: "POST" })).status,
      ).toBe(401);

      // 4. Chunked request body > 2MB without Content-Length is cancelled mid-stream with 400
      let chunksProduced = 0;
      let streamCancelled = false;
      const chunkBytes = new Uint8Array(256 * 1024).fill(0x61); // 256 KiB of 'a'
      const oversizedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunksProduced === 0) {
            controller.enqueue(new TextEncoder().encode('{"pad":"'));
          }
          chunksProduced += 1;
          if (chunksProduced > 20) {
            controller.enqueue(new TextEncoder().encode('"}'));
            controller.close();
            return;
          }
          controller.enqueue(chunkBytes);
        },
        cancel() {
          streamCancelled = true;
        },
      });

      const oversizedReq = new Request("http://localhost/api/runs", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
        },
        body: oversizedStream,
      });
      const oversizedRes = await srv.app.fetch(oversizedReq);
      expect(oversizedRes.status).toBe(400);
      const oversizedJson = (await oversizedRes.json()) as {
        error: { code: string; message: string };
      };
      expect(oversizedJson.error.code).toBe("VALIDATION_ERROR");
      expect(oversizedJson.error.message).toContain("exceeds");
      expect(streamCancelled).toBe(true);
      expect(chunksProduced).toBeLessThanOrEqual(10);
    } finally {
      await srv.close();
    }
  });

  test("runs SSE/timeline seq parsing ignores empty Last-Event-ID and negative/decimal values", async () => {
    const runsRes = await serverBundle.app.request("/api/runs");
    const runsJson = (await runsRes.json()) as { runs: Array<{ id: string }> };
    const runId = runsJson.runs[0]!.id;

    const tlRes = await serverBundle.app.request(`/api/runs/${runId}/timeline`);
    const tlJson = (await tlRes.json()) as {
      events: Array<{ seq: number }>;
    };
    const finalSeq = tlJson.events[tlJson.events.length - 1]!.seq;

    // Empty Last-Event-ID must NOT shadow ?after=<finalSeq>
    const sseRes = await serverBundle.app.request(
      `/api/runs/${runId}/events?after=${finalSeq}`,
      {
        headers: { "last-event-id": "" },
      },
    );
    expect(sseRes.status).toBe(200);
    expect((await sseRes.text()).trim()).toBe("");

    // Negative / decimal after falls back to 0 cleanly
    const negTl = await serverBundle.app.request(
      `/api/runs/${runId}/timeline?after=-5`,
    );
    expect(negTl.status).toBe(200);
    expect(((await negTl.json()) as { events: unknown[] }).events.length).toBe(
      tlJson.events.length,
    );

    const floatTl = await serverBundle.app.request(
      `/api/runs/${runId}/timeline?after=1.5`,
    );
    expect(floatTl.status).toBe(200);
    expect(
      ((await floatTl.json()) as { events: unknown[] }).events.length,
    ).toBe(tlJson.events.length);

    // Pre-aborted SSE request stops immediately without replaying persisted events
    const abortAc = new AbortController();
    abortAc.abort();
    const abortedReq = new Request(
      `http://localhost/api/runs/${runId}/events`,
      { signal: abortAc.signal },
    );
    const abortedSse = await serverBundle.app.fetch(abortedReq);
    expect(abortedSse.status).toBe(200);
    expect((await abortedSse.text()).trim()).toBe("");
  });
});

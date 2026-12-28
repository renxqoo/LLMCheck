import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  type RequestBodyRewriter,
  SseStreamInspector,
  WireAuditProxy,
  buildForwardHeaders,
  buildRedactedCurl,
  createMaxOutputTokensRewriter,
  isSensitiveQueryKey,
  joinGeminiUrl,
  joinRelayUrl,
  mergeQueryParams,
  redactHeaders,
  redactQueryParams,
  redactSecretsInText,
  redactUrl,
} from "../src/index.ts";

describe("@llmcheck/wire-proxy", () => {
  let upstream: ReturnType<typeof Bun.serve>;
  let proxy: WireAuditProxy;
  let upstreamOrigin: string;

  beforeAll(async () => {
    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/chat/completions") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const enc = new TextEncoder();
              controller.enqueue(enc.encode(": keepalive\n\n"));
              controller.enqueue(
                enc.encode(
                  'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
                ),
              );
              controller.enqueue(enc.encode("data: [DONE]\n\n"));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (url.pathname === "/v1/media") {
          return Response.json({
            payload: "A".repeat(24_000),
            usageMetadata: { candidatesTokenCount: 900 },
          });
        }
        if (url.pathname === "/v1/big") {
          return Response.json({ payload: "A".repeat(24_000) });
        }
        return Response.json({ ok: true, echo: url.pathname });
      },
    });
    upstreamOrigin = `http://127.0.0.1:${upstream.port}`;
    proxy = new WireAuditProxy();
    await proxy.start();
  });

  afterAll(async () => {
    await proxy.stop();
    upstream.stop(true);
  });

  test("catalog-only routes forward normally without retaining per-lookup exchanges", async () => {
    const route = proxy.registerRoute({
      upstreamBaseUrl: upstreamOrigin,
      runId: "catalog-once",
      caseId: "catalog",
      captureExchanges: false,
    });
    try {
      const response = await fetch(route.proxyBaseUrl + "/v1/models");
      expect(await response.json()).toMatchObject({
        ok: true,
        echo: "/v1/models",
      });
    } finally {
      proxy.unregisterRoute(route.routeId);
    }
    expect(proxy.getExchanges("catalog-once")).toEqual([]);
  });

  test("redacts sensitive headers, query params, and secret tokens", () => {
    const h = redactHeaders({
      Authorization: "Bearer sk-secret1234567890",
      "x-api-key": "sk-ant-9876543210abcdef",
      "Content-Type": "application/json",
    });
    expect(h.authorization).not.toContain("secret1234567890");
    expect(h.authorization?.startsWith("Bearer ")).toBe(true);
    expect(h["x-api-key"]).not.toContain("9876543210");
    expect(h["content-type"]).toBe("application/json");

    expect(
      redactUrl("https://api.example.com/v1?key=AIzaSySecretKey123456&alt=sse"),
    ).toBe("https://api.example.com/v1?key=***&alt=sse");
    expect(isSensitiveQueryKey("access_key")).toBe(true);
    expect(isSensitiveQueryKey("API_TOKEN")).toBe(true);
    expect(isSensitiveQueryKey("hmac_sig")).toBe(true);
    expect(isSensitiveQueryKey("api-version")).toBe(false);
    expect(isSensitiveQueryKey("alt")).toBe(false);
    expect(
      redactUrl(
        "https://api.example.com/v1/chat?access_key=plain-ak-9876&api_token=tok-xyz-5432&client_secret=sec-1111&user_auth=au-2222&db_password=pw-3333&hmac_sig=sig-4444&api-version=2024-10-21&alt=sse",
      ),
    ).toBe(
      "https://api.example.com/v1/chat?access_key=***&api_token=***&client_secret=***&user_auth=***&db_password=***&hmac_sig=***&api-version=2024-10-21&alt=sse",
    );
    expect(
      redactSecretsInText("leaked my-custom-secret-999", [
        "my-custom-secret-999",
      ]),
    ).toBe("leaked ***REDACTED***");
  });

  test("distinguishes literal U+FFFD from malformed and incomplete bytes across splits", () => {
    const valid = new TextEncoder().encode('data: {"text":"“�”🚀"}\n\n');
    for (let i = 0; i <= valid.length; i++) {
      const inspector = new SseStreamInspector({ startedAtMs: 0 });
      inspector.pushChunk(valid.slice(0, i), 1);
      inspector.pushChunk(valid.slice(i), 2);
      expect(inspector.finish().stats.utf8ReplacementCount).toBe(0);
    }
    const invalid = new SseStreamInspector({ startedAtMs: 0 });
    invalid.pushChunk(new Uint8Array([...valid, 0x80, 0xef, 0xbf]), 1);
    expect(invalid.finish().stats.utf8ReplacementCount).toBe(2);
  });

  test("detects corrupted UTF-8 bytes and invalid JSON in SSE inspector", () => {
    const inspector = new SseStreamInspector({ startedAtMs: 0 });
    // Invalid standalone UTF-8 continuation byte 0x80 inside SSE data
    const badChunk = new Uint8Array([
      ...new TextEncoder().encode("data: not-json "),
      0x80,
      ...new TextEncoder().encode("\n\n"),
    ]);
    inspector.pushChunk(badChunk, 10);
    const result = inspector.finish();
    expect(result.stats.utf8ReplacementCount).toBeGreaterThan(0);
    expect(result.stats.invalidJsonFrames).toBe(1);
    expect(result.stats.hasDoneSentinel).toBe(false);
  });

  test("forwards SSE transparently, redacts keys, and captures exact frame stats", async () => {
    const secret = "sk-live-super-secret-key-9999";
    const { proxyBaseUrl, routeId } = proxy.registerRoute({
      runId: "run_test_1",
      caseId: "case_sse",
      protocol: "openai-chat",
      upstreamBaseUrl: upstreamOrigin,
      knownSecrets: [secret],
    });

    const resp = await fetch(
      `${proxyBaseUrl}/v1/chat/completions?key=${secret}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${secret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "gpt-5", stream: true }),
      },
    );

    const bodyText = await resp.text();
    expect(resp.status).toBe(200);
    expect(bodyText).toContain("你好");

    const exchanges = proxy.getExchanges("run_test_1", "case_sse");
    expect(exchanges.length).toBe(1);
    const ex = exchanges[0]!;
    expect(ex.urlRedacted).not.toContain(secret);
    expect(JSON.stringify(ex)).not.toContain(secret);
    expect(ex.sseStats?.isEventStream).toBe(true);
    expect(ex.sseStats?.hasDoneSentinel).toBe(true);
    expect(ex.sseStats?.commentCount).toBe(1);
    expect(ex.sseStats?.utf8ReplacementCount).toBe(0);
    expect(ex.reproCurl).toBeDefined();
    expect(ex.reproCurl).not.toContain(secret);
    expect(ex.timings.ttfbMs).toBeGreaterThanOrEqual(0);
    proxy.unregisterRoute(routeId);
  });

  test("supports traceMode compact vs full and builds secret-free repro curl", async () => {
    const secret = "sk-ant-never-leak-curl-555555";
    const curl = buildRedactedCurl({
      method: "POST",
      urlRedacted: "https://relay.example.com/v1/messages",
      requestHeaders: redactHeaders({
        "x-api-key": secret,
        "content-type": "application/json",
      }),
      requestBodyPreview: JSON.stringify({ model: "claude-opus-4-6" }),
    });
    expect(curl).toContain("curl -i -sS -X POST");
    expect(curl).not.toContain(secret);

    const compactRoute = proxy.registerRoute({
      runId: "run_trace",
      caseId: "compact_case",
      protocol: "openai-chat",
      upstreamBaseUrl: upstreamOrigin,
      knownSecrets: [secret],
      traceMode: "compact",
    });
    await fetch(`${compactRoute.proxyBaseUrl}/v1/big`);
    const compactEx = proxy.getExchanges("run_trace", "compact_case")[0]!;
    expect(compactEx.traceMode).toBe("compact");
    expect(compactEx.responseBodyTruncated).toBe(true);
    expect(compactEx.responseBodyPreview.length).toBeLessThan(17_000);
    const media = await fetch(`${compactRoute.proxyBaseUrl}/v1/media`);
    expect((await media.text()).length).toBeGreaterThan(24_000);
    const trace = proxy.getExchanges("run_trace", "compact_case").at(-1)!;
    expect(trace.responseBodyTruncated).toBe(true);
    expect(JSON.parse(trace.responseBodyPreview)).toEqual({
      usageMetadata: { candidatesTokenCount: 900 },
    });
    proxy.unregisterRoute(compactRoute.routeId);

    const fullRoute = proxy.registerRoute({
      runId: "run_trace",
      caseId: "full_case",
      protocol: "openai-chat",
      upstreamBaseUrl: upstreamOrigin,
      knownSecrets: [secret],
      traceMode: "full",
    });
    await fetch(`${fullRoute.proxyBaseUrl}/v1/big`);
    const fullEx = proxy.getExchanges("run_trace", "full_case")[0]!;
    expect(fullEx.traceMode).toBe("full");
    expect(fullEx.responseBodyTruncated).toBe(false);
    expect(fullEx.responseBodyPreview.length).toBeGreaterThan(23_500);
    proxy.unregisterRoute(fullRoute.routeId);
  });
});

test("route cancellation disconnects a pending upstream before fallback", async () => {
  for (const source of ["budget", "unregister"]) {
    const budget = new AbortController();
    const started = Promise.withResolvers<void>(),
      stopped = Promise.withResolvers<void>();
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        req.signal.addEventListener("abort", () => stopped.resolve(), {
          once: true,
        });
        started.resolve();
        await stopped.promise;
        return new Response("late");
      },
    });
    const proxy = new WireAuditProxy();
    try {
      await proxy.start();
      const route = proxy.registerRoute({
        runId: "run",
        caseId: "case",
        signal: budget.signal,
        upstreamBaseUrl: "http://127.0.0.1:" + upstream.port,
        blockPrivateNetwork: false,
      });
      const response = fetch(route.proxyBaseUrl + "/v1/responses", {
        method: "POST",
        body: "{}",
      });
      await started.promise;
      if (source === "budget") budget.abort();
      else proxy.unregisterRoute(route.routeId);
      expect((await response).status).toBe(499);
      await stopped.promise;
      expect(proxy.getExchanges("run")[0]?.statusCode).toBe(499);
    } finally {
      stopped.resolve();
      await proxy.stop();
      upstream.stop(true);
    }
  }
}, 5000);

test("explicit agent output ceiling applies to auxiliary calls without raising smaller limits", async () => {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      return Response.json(await r.json());
    },
  });
  const proxy = new WireAuditProxy();
  try {
    await proxy.start();
    for (const cap of [128, undefined]) {
      const route = proxy.registerRoute({
        runId: "limits",
        caseId: "helper",
        maxOutputTokens: cap,
        upstreamBaseUrl: upstream.url.origin,
        blockPrivateNetwork: false,
      });
      const post = async (path: string, body: Record<string, unknown>) =>
        (
          await fetch(route.proxyBaseUrl + "/v1/" + path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          })
        ).json();
      expect(await post("messages", { max_tokens: 128000 })).toEqual({
        max_tokens: cap ?? 128000,
      });
      expect(
        await post("chat/completions", { max_completion_tokens: 32 }),
      ).toEqual({ max_completion_tokens: 32 });
      expect(await post("responses", {})).toEqual(
        cap ? { max_output_tokens: cap } : {},
      );
      if (cap) {
        for (const budget of [1024, 2048, 4096]) {
          const result = await post("messages", {
            max_tokens: budget + 100,
            thinking: { type: "enabled", budget_tokens: budget },
          });
          expect(result.error.code).toBe("output_limit_conflict");
        }
        for (const path of [
          "models/fixture:generateContent",
          "models/fixture:streamGenerateContent",
        ]) {
          expect(
            await post(path, {
              generationConfig: { temperature: 0, maxOutputTokens: 2000 },
            }),
          ).toEqual({
            generationConfig: { temperature: 0, maxOutputTokens: 128 },
          });
        }
      }
      expect(await post("images/generations", {})).toEqual({});
    }
  } finally {
    await proxy.stop();
    upstream.stop(true);
  }
});

test("URL joiners support Azure OpenAI deployment paths, Vertex AI Gemini paths, and extraQueryParams forwarding", async () => {
  expect(
    joinRelayUrl(
      "https://my-res.openai.azure.com/openai/deployments/gpt-4o?api-version=2024-10-21",
      "/v1/chat/completions",
    ),
  ).toBe(
    "https://my-res.openai.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=2024-10-21",
  );
  expect(
    joinGeminiUrl(
      "https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google",
      "/models/gemini-2.5-pro:streamGenerateContent",
      "?alt=sse",
    ),
  ).toBe(
    "https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
  );
  expect(
    mergeQueryParams("https://example.com/v1/chat?foo=1", {
      "api-version": "2024-10-21",
      foo: "ignored",
    }),
  ).toBe("https://example.com/v1/chat?foo=1&api-version=2024-10-21");

  let receivedUrl = "";
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      receivedUrl = req.url;
      return Response.json({ ok: true });
    },
  });
  const proxy = new WireAuditProxy();
  try {
    await proxy.start();
    const route = proxy.registerRoute({
      runId: "azure-run",
      caseId: "azure-case",
      upstreamBaseUrl: `${upstream.url.origin}/openai/deployments/gpt-4o`,
      extraQueryParams: {
        "api-version": "2024-10-21",
        token: "secret-tok-999",
      },
      knownSecrets: ["secret-tok-999"],
    });
    const res = await fetch(`${route.proxyBaseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "api-key": "az-key-1234567890",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(receivedUrl).toContain(
      "/openai/deployments/gpt-4o/chat/completions",
    );
    expect(receivedUrl).toContain("api-version=2024-10-21");
    const ex = proxy.getExchanges("azure-run")[0]!;
    expect(ex.urlRedacted).not.toContain("secret-tok-999");
    expect(ex.requestHeaders["api-key"]).not.toContain("1234567890");
    proxy.unregisterRoute(route.routeId);

    // Verify redactQueryParams preserves key casing and masks sensitive keys
    const redactedQp = redactQueryParams({
      apiVersion: "2024-10-21",
      key: "plain-secret-value-123",
      api_key: "az-99999999",
      sig: "sas-signature-abcdef",
    });
    expect(redactedQp.apiVersion).toBe("2024-10-21");
    expect(redactedQp.key).not.toContain("plain-secret");
    expect(redactedQp.api_key).not.toContain("99999999");
    expect(redactedQp.sig).not.toContain("abcdef");

    // Verify WireAuditProxy routes /v1beta/... cleanly onto Vertex AI, /v1beta, and /v1 base URLs
    const geminiCases: Array<[string, string, string]> = [
      [
        `${upstream.url.origin}/v1/projects/p1/locations/us-central1/publishers/google`,
        "/v1beta/models/gemini-2.5-pro:generateContent",
        "/v1/projects/p1/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent",
      ],
      [
        `${upstream.url.origin}/v1/projects/p1/locations/us-central1/publishers/google/models`,
        "/v1beta/models/gemini-2.5-pro:generateContent",
        "/v1/projects/p1/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent",
      ],
      [
        `${upstream.url.origin}/v1beta`,
        "/v1beta/models/gemini-2.5-pro:generateContent",
        "/v1beta/models/gemini-2.5-pro:generateContent",
      ],
      [
        `${upstream.url.origin}/v1`,
        "/v1beta/models/gemini-2.5-pro:generateContent",
        "/v1beta/models/gemini-2.5-pro:generateContent",
      ],
    ];
    for (const [base, suffix, expectedPath] of geminiCases) {
      const r = proxy.registerRoute({
        runId: "gem-proxy-run",
        caseId: "gem-case",
        upstreamBaseUrl: base,
      });
      await fetch(`${r.proxyBaseUrl}${suffix}`, { method: "POST", body: "{}" });
      expect(new URL(receivedUrl).pathname).toBe(expectedPath);
      proxy.unregisterRoute(r.routeId);
    }
    expect(
      joinRelayUrl(
        "https://generativelanguage.googleapis.com/v1beta",
        "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
      ),
    ).toBe(
      "https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    );
  } finally {
    await proxy.stop();
    upstream.stop(true);
  }
});

test("non-SSE responses exceeding maxResponseBytes cancel upstream stream, return 502, and record WireExchange.error", async () => {
  let chunksEnqueued = 0;
  let streamCancelled = false;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/exact-limit") {
        return new Response("E".repeat(1024), {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      if (url.pathname === "/v1/fixed-too-large") {
        return new Response("F".repeat(4096), {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      if (url.pathname === "/v1/stream-too-large") {
        chunksEnqueued = 0;
        streamCancelled = false;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (chunksEnqueued >= 200) {
              controller.close();
              return;
            }
            chunksEnqueued += 1;
            controller.enqueue(new Uint8Array(512).fill(0x41));
            await Bun.sleep(5);
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return Response.json({ ok: true });
    },
  });

  const proxy = new WireAuditProxy();
  try {
    await proxy.start();
    const route = proxy.registerRoute({
      runId: "run_max_bytes",
      caseId: "case_max_bytes",
      upstreamBaseUrl: upstream.url.origin,
      maxResponseBytes: 1024,
    });

    const exactResp = await fetch(`${route.proxyBaseUrl}/v1/exact-limit`);
    expect(exactResp.status).toBe(200);
    expect(await exactResp.text()).toBe("E".repeat(1024));

    const streamResp = await fetch(`${route.proxyBaseUrl}/v1/stream-too-large`);
    expect(streamResp.status).toBe(502);
    const streamBody = (await streamResp.json()) as {
      error?: { code?: string; message?: string };
    };
    expect(streamBody.error?.code).toBe("UPSTREAM_RESPONSE_TOO_LARGE");
    // Give upstream cancel callback a brief tick to settle
    for (let i = 0; i < 20 && !streamCancelled; i++) {
      await Bun.sleep(10);
    }
    expect(streamCancelled).toBe(true);
    expect(chunksEnqueued).toBeLessThan(200);

    const fixedResp = await fetch(`${route.proxyBaseUrl}/v1/fixed-too-large`);
    expect(fixedResp.status).toBe(502);
    const fixedBody = (await fixedResp.json()) as {
      error?: { code?: string; message?: string };
    };
    expect(fixedBody.error?.code).toBe("UPSTREAM_RESPONSE_TOO_LARGE");

    const exchanges = proxy.getExchanges("run_max_bytes", "case_max_bytes");
    expect(exchanges.length).toBe(3);
    expect(exchanges[0]?.error).toBeUndefined();
    expect(exchanges[1]?.error).toContain("maxResponseBytes");
    expect(exchanges[2]?.error).toContain("maxResponseBytes");
    proxy.unregisterRoute(route.routeId);
  } finally {
    await proxy.stop();
    upstream.stop(true);
  }
}, 5000);

test("active WebSocket connections close both client and upstream on unregisterRoute or route.signal.abort()", async () => {
  for (const source of ["unregister", "signal"] as const) {
    const controller = new AbortController();
    const upstreamOpened = Promise.withResolvers<void>();
    const upstreamClosed = Promise.withResolvers<void>();
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req)) return undefined;
        return new Response("upgrade required", { status: 426 });
      },
      websocket: {
        open(ws) {
          upstreamOpened.resolve();
          ws.send("welcome");
        },
        message(ws, msg) {
          ws.send(`echo:${String(msg)}`);
        },
        close() {
          upstreamClosed.resolve();
        },
      },
    });

    const proxy = new WireAuditProxy();
    try {
      await proxy.start();
      const route = proxy.registerRoute({
        runId: `run_ws_${source}`,
        caseId: `case_ws_${source}`,
        signal: controller.signal,
        upstreamBaseUrl: upstream.url.origin,
      });

      const clientOpened = Promise.withResolvers<void>();
      const clientEcho = Promise.withResolvers<string>();
      const clientClosed = Promise.withResolvers<void>();

      const wsUrl = `${route.proxyBaseUrl.replace(/^http:/, "ws:")}/v1/realtime`;
      const client = new WebSocket(wsUrl);
      client.addEventListener("open", () => {
        clientOpened.resolve();
        client.send("ping");
      });
      client.addEventListener("message", (ev) => {
        const text = String(ev.data);
        if (text === "echo:ping") clientEcho.resolve(text);
      });
      client.addEventListener("close", () => {
        clientClosed.resolve();
      });

      await Promise.all([
        clientOpened.promise,
        upstreamOpened.promise,
        clientEcho.promise,
      ]);

      if (source === "signal") {
        controller.abort();
      } else {
        proxy.unregisterRoute(route.routeId);
      }

      const closedWithinTimeout = await Promise.race([
        Promise.all([clientClosed.promise, upstreamClosed.promise]).then(
          () => true,
        ),
        Bun.sleep(800).then(() => false),
      ]);
      expect(closedWithinTimeout).toBe(true);

      // Allow any async close callbacks to flush and confirm exactly one WireExchange is recorded
      await Bun.sleep(30);
      const exchanges = proxy.getExchanges(
        `run_ws_${source}`,
        `case_ws_${source}`,
      );
      expect(exchanges.length).toBe(1);
      expect(exchanges[0]?.method).toBe("WS");
      expect(exchanges[0]?.statusCode).toBe(101);
      expect(exchanges[0]?.timings.chunkCount).toBeGreaterThanOrEqual(2);
      expect(exchanges[0]?.responseByteLength).toBeGreaterThan(0);
      if (source === "signal") {
        expect(exchanges[0]?.error).toBeDefined();
        // Subsequent WS upgrade on an already-aborted route signal is rejected immediately
        const rejectedResp = await fetch(`${route.proxyBaseUrl}/v1/realtime`, {
          headers: {
            upgrade: "websocket",
            connection: "Upgrade",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-version": "13",
          },
        });
        expect(rejectedResp.status).toBe(499);
      }
      client.close();
    } finally {
      await proxy.stop();
      upstream.stop(true);
    }
  }
}, 5000);

test("rewriteRequestBody hook rewrites request bytes, short-circuits with Response, and overrides maxOutputTokens", async () => {
  let upstreamHits = 0;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      upstreamHits += 1;
      const body = await req.json();
      return Response.json({ path: new URL(req.url).pathname, body });
    },
  });

  const proxy = new WireAuditProxy();
  try {
    await proxy.start();
    const customRewriter: RequestBodyRewriter = (bytes, url) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith("/blocked")) {
        return Response.json(
          { error: { code: "custom_blocked", path: pathname } },
          { status: 418 },
        );
      }
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<
        string,
        unknown
      >;
      return new TextEncoder().encode(
        JSON.stringify({
          ...parsed,
          rewrittenByHook: true,
          seenPath: pathname,
        }),
      );
    };

    const route = proxy.registerRoute({
      runId: "run_rewriter",
      caseId: "case_rewriter",
      upstreamBaseUrl: upstream.url.origin,
      maxOutputTokens: 16,
      rewriteRequestBody: customRewriter,
    });

    const echoResp = await fetch(`${route.proxyBaseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ max_tokens: 999, model: "gpt-5" }),
    });
    expect(echoResp.status).toBe(200);
    expect(await echoResp.json()).toEqual({
      path: "/v1/chat/completions",
      body: {
        max_tokens: 999,
        model: "gpt-5",
        rewrittenByHook: true,
        seenPath: "/v1/chat/completions",
      },
    });
    expect(upstreamHits).toBe(1);

    const exchanges = proxy.getExchanges("run_rewriter", "case_rewriter");
    expect(exchanges.length).toBe(1);
    expect(exchanges[0]?.requestBodyPreview).toContain("rewrittenByHook");

    const blockedResp = await fetch(`${route.proxyBaseUrl}/v1/blocked`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    });
    expect(blockedResp.status).toBe(418);
    expect(await blockedResp.json()).toEqual({
      error: { code: "custom_blocked", path: "/v1/blocked" },
    });
    expect(upstreamHits).toBe(1);

    // Direct helper test for createMaxOutputTokensRewriter
    const capRewriter = createMaxOutputTokensRewriter(64);
    const capped = capRewriter(
      new TextEncoder().encode(JSON.stringify({ max_tokens: 4096 })),
      "https://api.example.com/v1/messages",
    );
    expect(capped instanceof Uint8Array).toBe(true);
    expect(JSON.parse(new TextDecoder().decode(capped as Uint8Array))).toEqual({
      max_tokens: 64,
    });
    const conflict = capRewriter(
      new TextEncoder().encode(
        JSON.stringify({ max_tokens: 50, max_completion_tokens: 50 }),
      ),
      "https://api.example.com/v1/chat/completions",
    );
    expect(conflict instanceof Response).toBe(true);
    expect((conflict as Response).status).toBe(400);

    proxy.unregisterRoute(route.routeId);
  } finally {
    await proxy.stop();
    upstream.stop(true);
  }
});

test("buildForwardHeaders strips hop-by-hop/stripHeaders, applies extra/override precedence, and redacts secrets", () => {
  expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(128 * 1024 * 1024);
  const incoming = new Headers({
    Host: "127.0.0.1:9999",
    Connection: "keep-alive",
    Upgrade: "websocket",
    Authorization: "Bearer dummy-sandbox-key",
    "X-Custom": "from-client",
    "X-Drop-Me": "should-strip",
  });
  const secret = "sk-real-secret-key-987654";
  const result = buildForwardHeaders(incoming, {
    knownSecrets: [secret],
    stripHeaders: ["authorization", "x-drop-me"],
    extraHeaders: {
      "x-custom": "ignored-extra",
      "x-added": "from-extra",
      "x-drop-me": "also-stripped",
    },
    overrideHeaders: {
      authorization: `Bearer ${secret}`,
      host: "ignored-hop-by-hop",
    },
  });

  expect(result.record.host).toBeUndefined();
  expect(result.record.connection).toBeUndefined();
  expect(result.record.upgrade).toBeUndefined();
  expect(result.record["x-drop-me"]).toBeUndefined();
  expect(result.record["x-custom"]).toBe("from-client");
  expect(result.record["x-added"]).toBe("from-extra");
  expect(result.record.authorization).toBe(`Bearer ${secret}`);
  expect(result.headers.get("authorization")).toBe(`Bearer ${secret}`);
  expect(result.headers.get("x-added")).toBe("from-extra");
  expect(result.redacted.authorization).not.toContain(secret);
  expect(result.redacted.authorization?.startsWith("Bearer ")).toBe(true);
});

test("compact SseStreamInspector retains usage from oversized response.completed frames and >maxStoredFrames streams", () => {
  const secret = "sk-sse-secret-99999999";
  const inspector = new SseStreamInspector({
    startedAtMs: 0,
    maxStoredFrames: 8,
    maxFrameDataChars: 1024,
    knownSecrets: [secret],
  });
  const enc = new TextEncoder();

  // Emit more delta frames than maxStoredFrames (8)
  for (let i = 0; i < 12; i++) {
    inspector.pushChunk(
      enc.encode(
        `event: response.output_text.delta\ndata: ${JSON.stringify({
          type: "response.output_text.delta",
          delta: `tok${i}`,
        })}\n\n`,
      ),
      i + 1,
    );
  }

  // Oversized >60KB response.completed frame with huge tools & usage.attribution
  const attributionItems: Record<string, unknown> = {};
  for (let i = 0; i < 120; i++) {
    attributionItems[`item_${i}`] = {
      input_tokens: 10,
      cached_tokens: 9,
      note: `secret=${secret}`,
    };
  }
  const completedPayload = {
    type: "response.completed",
    response: {
      id: "resp_big_1",
      model: "gpt-6.3-astra",
      status: "completed",
      tools: Array.from({ length: 40 }, (_, i) => ({
        name: `tool_${i}`,
        description: "D".repeat(1200),
      })),
      usage: {
        input_tokens: 8899,
        input_tokens_details: {
          cached_tokens: 8834,
          cache_write_tokens: 0,
        },
        output_tokens: 21,
        output_tokens_details: {
          reasoning_tokens: 4,
        },
        total_tokens: 8920,
        attribution: { items: attributionItems },
      },
    },
  };
  inspector.pushChunk(
    enc.encode(
      `event: response.completed\ndata: ${JSON.stringify(completedPayload)}\n\n`,
    ),
    20,
  );

  const inspected = inspector.finish();
  expect(inspected.frames.length).toBeLessThanOrEqual(8);
  const completedFrame = inspected.frames.find(
    (f) => f.event === "response.completed",
  );
  expect(completedFrame).toBeDefined();
  expect(completedFrame!.data.length).toBeLessThanOrEqual(1024);
  expect(completedFrame!.data).not.toContain(secret);
  const parsed = JSON.parse(completedFrame!.data) as {
    type?: string;
    response?: {
      usage?: {
        input_tokens?: number;
        input_tokens_details?: { cached_tokens?: number };
        output_tokens?: number;
        output_tokens_details?: { reasoning_tokens?: number };
        total_tokens?: number;
      };
    };
  };
  expect(parsed.type).toBe("response.completed");
  expect(parsed.response?.usage?.input_tokens).toBe(8899);
  expect(parsed.response?.usage?.input_tokens_details?.cached_tokens).toBe(
    8834,
  );
  expect(parsed.response?.usage?.output_tokens).toBe(21);
  expect(parsed.response?.usage?.output_tokens_details?.reasoning_tokens).toBe(
    4,
  );
  expect(parsed.response?.usage?.total_tokens).toBe(8920);
});

test("compact SseStreamInspector ignores usage:null and empty usage:{}, retains Anthropic start+delta, handles backslash secrets and nested detail bloat", async () => {
  const enc = new TextEncoder();

  // 1. OpenAI Chat usage:null chunks must not poison usageFrameSeqs, and empty usage:{} must not evict real usage
  const chatInspector = new SseStreamInspector({
    startedAtMs: 0,
    maxStoredFrames: 4,
    maxFrameDataChars: 1024,
  });
  for (let i = 0; i < 4; i++) {
    chatInspector.pushChunk(
      enc.encode(
        `data: ${JSON.stringify({ choices: [{ delta: { content: `c${i}` } }], usage: null })}\n\n`,
      ),
      i + 1,
    );
  }
  chatInspector.pushChunk(
    enc.encode(
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 400 } } })}\n\n`,
    ),
    10,
  );
  chatInspector.pushChunk(
    enc.encode(`data: ${JSON.stringify({ choices: [], usage: {} })}\n\n`),
    11,
  );
  chatInspector.pushChunk(enc.encode("data: [DONE]\n\n"), 12);
  const chatRes = chatInspector.finish();
  expect(chatRes.frames.length).toBe(4);
  expect(
    chatRes.frames.some((f) => f.data.includes('"prompt_tokens":500')),
  ).toBe(true);

  // 2. Anthropic message_start + message_delta both survive past maxStoredFrames
  const anthInspector = new SseStreamInspector({
    startedAtMs: 0,
    maxStoredFrames: 4,
    maxFrameDataChars: 1024,
  });
  anthInspector.pushChunk(
    enc.encode(
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 120, cache_read_input_tokens: 900 } } })}\n\n`,
    ),
    1,
  );
  for (let i = 0; i < 6; i++) {
    anthInspector.pushChunk(
      enc.encode(
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { text: `x${i}` } })}\n\n`,
      ),
      i + 2,
    );
  }
  anthInspector.pushChunk(
    enc.encode(
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 44 } })}\n\n`,
    ),
    20,
  );
  const anthRes = anthInspector.finish();
  expect(anthRes.frames.length).toBe(4);
  expect(anthRes.frames.some((f) => f.event === "message_start")).toBe(true);
  expect(anthRes.frames.some((f) => f.event === "message_delta")).toBe(true);

  // 3. Backslash-ending secret + oversized nested input_tokens_details still yields compact redacted usage
  const bsSecret = "pass123\\";
  const bsInspector = new SseStreamInspector({
    startedAtMs: 0,
    maxStoredFrames: 4,
    maxFrameDataChars: 512,
    knownSecrets: [bsSecret],
  });
  bsInspector.pushChunk(
    enc.encode(
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        note: bsSecret,
        response: {
          usage: {
            input_tokens: 4000,
            output_tokens: 15,
            input_tokens_details: {
              cached_tokens: 3500,
              debug_segments: "Z".repeat(3000),
            },
          },
        },
      })}\n\n`,
    ),
    1,
  );
  const bsRes = bsInspector.finish();
  expect(bsRes.frames.length).toBe(1);
  expect(bsRes.frames[0]!.data).not.toContain(bsSecret);
  expect(JSON.parse(bsRes.frames[0]!.data)).toEqual({
    type: "response.completed",
    response: {
      usage: {
        input_tokens: 4000,
        output_tokens: 15,
        input_tokens_details: { cached_tokens: 3500 },
      },
    },
  });

  // 4. maxStoredFrames = 0 stays empty safely
  const zeroInspector = new SseStreamInspector({
    startedAtMs: 0,
    maxStoredFrames: 0,
    maxFrameDataChars: 512,
  });
  zeroInspector.pushChunk(
    enc.encode(
      `data: ${JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\n`,
    ),
    1,
  );
  expect(zeroInspector.finish().frames).toEqual([]);

  // 5. responsePreview keeps normal truncated prefix when oversized JSON only has empty usage:{}
  const { responsePreview } = await import("../src/exchange-builder.ts");
  const emptyUsageJson = JSON.stringify({
    payload: "A".repeat(20_000),
    usage: {},
  });
  const preview = responsePreview(enc.encode(emptyUsageJson), [], "compact");
  expect(preview.truncated).toBe(true);
  expect(preview.preview).toContain("AAAA");
  expect(preview.preview).not.toBe('{"usage":{}}');
});

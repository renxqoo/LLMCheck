import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  ALPHA_LOWER,
  ALPHA_NUM,
  SECRET_CHARS,
  forAll,
} from "@llmcheck/spec/testing";
import {
  SseStreamInspector,
  WireAuditProxy,
  buildRedactedCurl,
  extractCompactUsageJson,
  isPrivateIpAddress,
  joinGeminiUrl,
  joinRelayUrl,
  maskSecretValue,
  redactHeaders,
  redactSecretsInText,
  redactUrl,
  validateOutboundUrl,
} from "../src/index.ts";

describe("@llmcheck/wire-proxy property & invariant tests", () => {
  test("INV-01: secret redaction never crashes and removes raw, URL-encoded, prefix-overlapping, pattern, env:, and Telegram secrets", () => {
    forAll(
      { name: "INV-01 redaction completeness", seed: 0x1001, trials: 300 },
      (rng) => {
        const skAnt = `sk-ant-${rng.string(ALPHA_NUM + "_-", 10, 24)}`;
        const sk = `sk-${rng.string(ALPHA_NUM + "_-", 10, 24)}`;
        const aiza = `AIza${rng.string(ALPHA_NUM + "_-", 18, 28)}`;
        const bearerTok = rng.string(ALPHA_NUM + "._-", 14, 28);
        const prefixSecret = rng.string(SECRET_CHARS, 8, 12);
        const longerSecret = `${prefixSecret}${rng.string(SECRET_CHARS, 6, 12)}`;
        const urlSpecialSecret = `tok+${rng.string(ALPHA_NUM, 6, 10)}/=${rng.string(ALPHA_NUM, 4, 8)}`;
        const telegramToken = `${rng.int(100000, 999999)}:${rng.string(ALPHA_NUM + "_-", 20, 30)}`;

        const payload = [
          `ant=${skAnt}`,
          `oa=${sk}`,
          `gm=${aiza}`,
          `Authorization: Bearer ${bearerTok}`,
          `full=${longerSecret}`,
          `enc=${encodeURIComponent(urlSpecialSecret)}`,
          `raw=${urlSpecialSecret}`,
          `tg=https://api.telegram.org/bot${telegramToken}/sendMessage`,
        ].join(" | ");

        // Deliberately pass shorter prefix BEFORE longer secret to prove longest-first ordering
        const known = [prefixSecret, longerSecret, urlSpecialSecret];
        const redacted = redactSecretsInText(payload, known);

        expect(redacted).not.toContain(skAnt);
        expect(redacted).not.toContain(sk);
        expect(redacted).not.toContain(aiza);
        expect(redacted).not.toContain(bearerTok);
        expect(redacted).not.toContain(longerSecret);
        expect(redacted).not.toContain(urlSpecialSecret);
        expect(redacted).not.toContain(encodeURIComponent(urlSpecialSecret));
        // Longest-first ensures the trailing suffix of longerSecret is not left dangling
        const trailingSuffix = longerSecret.slice(prefixSecret.length);
        expect(redacted).not.toContain(`***REDACTED***${trailingSuffix}`);

        // Redact URL must hide Telegram, Slack, Feishu, and generic webhook path tokens, userinfo, and sensitive query params
        const tgUrl = redactUrl(
          `https://user:pass@api.telegram.org/bot${telegramToken}/sendMessage?key=${urlSpecialSecret}&token=${sk}&ok=1`,
          known,
        );
        expect(tgUrl).not.toContain(telegramToken);
        expect(tgUrl).not.toContain(urlSpecialSecret);
        expect(tgUrl).not.toContain(encodeURIComponent(urlSpecialSecret));
        expect(tgUrl).not.toContain(sk);
        expect(tgUrl).not.toContain("user:pass");
        expect(tgUrl).toContain("ok=1");

        const slackToken = rng.string(ALPHA_NUM, 16, 24);
        const slackUrl = redactUrl(
          `https://hooks.slack.com/services/T123456/B789012/${slackToken}`,
        );
        expect(slackUrl).not.toContain(slackToken);

        const feishuToken = rng.string(ALPHA_NUM + "-", 16, 28);
        const feishuUrl = redactUrl(
          `https://open.feishu.cn/open-apis/bot/v2/hook/${feishuToken}`,
        );
        expect(feishuUrl).not.toContain(feishuToken);

        // maskSecretValue must NEVER bypass "env:"-prefixed runtime credentials
        const envLookalike = `env:${rng.string(ALPHA_NUM, 10, 20)}`;
        expect(maskSecretValue(envLookalike)).not.toBe(envLookalike);
        expect(maskSecretValue(envLookalike)).toContain("***");

        const headers = redactHeaders(
          {
            Authorization: `Bearer ${envLookalike}`,
            "x-api-key": envLookalike,
            "x-goog-api-key": aiza,
            Cookie: `session=${longerSecret}`,
            "x-custom": `echo ${longerSecret}`,
          },
          known,
        );
        for (const v of Object.values(headers)) {
          expect(v).not.toContain(envLookalike);
          expect(v).not.toContain(aiza);
          expect(v).not.toContain(longerSecret);
        }

        // buildRedactedCurl must replace sensitive headers with placeholders and safely quote weird methods
        const curl = buildRedactedCurl({
          method: rng.bool(0.3) ? "POST; rm -rf /" : "POST",
          urlRedacted: tgUrl,
          requestHeaders: headers,
          requestBodyPreview: redactSecretsInText(
            JSON.stringify({ msg: longerSecret }),
            known,
          ),
        });
        expect(curl).not.toContain(longerSecret);
        expect(curl).not.toContain(envLookalike);
        expect(curl).toContain("Authorization: Bearer $API_KEY");
        expect(curl).toContain("Cookie: $COOKIE");
        if (curl.includes("rm -rf")) {
          expect(curl).toContain("'POST; rm -rf /'");
        }
      },
    );
  });

  test("INV-02: SSE chunk-partition invariance across arbitrary 1-byte, CRLF, and multi-byte UTF-8 splits", () => {
    const encoder = new TextEncoder();
    const corpus = [
      "你好世界🚀",
      "café naïve",
      "delta line with 🦀 and 日本語",
      '{"nested":"value","num":42}',
      "a".repeat(20),
    ];

    forAll(
      {
        name: "INV-02 SSE chunk-partition invariance",
        seed: 0x1002,
        trials: 200,
      },
      (rng) => {
        const lineEnding = rng.pick(["\n", "\r\n", "\r"]);
        const eventCount = rng.int(1, 10);
        const parts: string[] = [];

        for (let i = 0; i < eventCount; i++) {
          if (rng.bool(0.25)) {
            parts.push(`: keepalive-${i}${lineEnding}${lineEnding}`);
          }
          const hasEventName = rng.bool(0.5);
          if (hasEventName) {
            parts.push(`event: msg_${i}${lineEnding}`);
          }
          if (rng.bool(0.4)) {
            parts.push(`id: id_${i}${lineEnding}`);
          }
          const dataLines = rng.int(1, 2);
          for (let d = 0; d < dataLines; d++) {
            const text = rng.pick(corpus);
            const payload = JSON.stringify({ i, d, text });
            parts.push(`data: ${payload}${lineEnding}`);
          }
          parts.push(lineEnding);
        }
        parts.push(`data: [DONE]${lineEnding}${lineEnding}`);

        const rawBytes = encoder.encode(parts.join(""));

        // Reference: single whole chunk
        const refInspector = new SseStreamInspector({
          startedAtMs: 0,
          uncapped: true,
        });
        refInspector.pushChunk(rawBytes, 10);
        const refResult = refInspector.finish();

        // Partitioned: random byte cuts (including 1-byte mid-UTF-8 and mid-\r\n splits)
        const chunks = rng.partitionBytes(rawBytes, 40);
        const splitInspector = new SseStreamInspector({
          startedAtMs: 0,
          uncapped: true,
        });
        let t = 10;
        for (const chunk of chunks) {
          splitInspector.pushChunk(chunk, t);
          t += rng.int(0, 3);
        }
        const splitResult = splitInspector.finish();

        expect(splitResult.stats.utf8ReplacementCount).toBe(0);
        expect(splitResult.stats.frameCount).toBe(refResult.stats.frameCount);
        expect(splitResult.stats.commentCount).toBe(
          refResult.stats.commentCount,
        );
        expect(splitResult.stats.hasDoneSentinel).toBe(
          refResult.stats.hasDoneSentinel,
        );
        expect(splitResult.stats.invalidJsonFrames).toBe(
          refResult.stats.invalidJsonFrames,
        );
        expect(
          splitResult.frames.map((f) => ({
            event: f.event,
            id: f.id,
            data: f.data,
            isComment: f.isComment,
          })),
        ).toEqual(
          refResult.frames.map((f) => ({
            event: f.event,
            id: f.id,
            data: f.data,
            isComment: f.isComment,
          })),
        );
        // Every frame timestamp must be non-negative even if clock jitters
        for (const f of splitResult.frames) {
          expect(f.receivedAtMs).toBeGreaterThanOrEqual(0);
          expect(f.deltaMs).toBeGreaterThanOrEqual(0);
        }
      },
    );
  });

  test("INV-02b: SSE compact mode bounds stored frames and assembledText while uncapped mode preserves >500 frames", () => {
    const encoder = new TextEncoder();
    const compact = new SseStreamInspector({ startedAtMs: 0, uncapped: false });
    const full = new SseStreamInspector({ startedAtMs: 0, uncapped: true });
    for (let i = 0; i < 650; i++) {
      const chunk = encoder.encode(`data: {"seq":${i}}\n\n`);
      compact.pushChunk(chunk, i);
      full.pushChunk(chunk, i);
    }
    const cRes = compact.finish();
    const fRes = full.finish();
    expect(cRes.stats.frameCount).toBe(650);
    expect(cRes.frames.length).toBe(500);
    expect(fRes.stats.frameCount).toBe(650);
    expect(fRes.frames.length).toBe(650);
  });

  test("INV-03: RFC 6890 IPv4 and IPv6 SSRF classifier blocks all private/reserved ranges and allows public IPs including IPv4-mapped public", () => {
    const privateIpv4Generators: Array<
      (rng: Parameters<Parameters<typeof forAll>[1]>[0]) => string
    > = [
      (r) => `0.${r.int(0, 255)}.${r.int(0, 255)}.${r.int(0, 255)}`,
      (r) => `10.${r.int(0, 255)}.${r.int(0, 255)}.${r.int(0, 255)}`,
      (r) => `100.${r.int(64, 127)}.${r.int(0, 255)}.${r.int(0, 255)}`,
      (r) => `127.${r.int(0, 255)}.${r.int(0, 255)}.${r.int(0, 255)}`,
      (r) => `169.254.${r.int(0, 255)}.${r.int(0, 255)}`,
      (r) => `172.${r.int(16, 31)}.${r.int(0, 255)}.${r.int(0, 255)}`,
      (r) => `192.0.0.${r.int(0, 255)}`,
      (r) => `192.0.2.${r.int(0, 255)}`,
      (r) => `192.168.${r.int(0, 255)}.${r.int(0, 255)}`,
      (r) => `198.${r.pick([18, 19])}.${r.int(0, 255)}.${r.int(0, 255)}`,
      (r) => `198.51.100.${r.int(0, 255)}`,
      (r) => `203.0.113.${r.int(0, 255)}`,
      (r) =>
        `${r.int(224, 255)}.${r.int(0, 255)}.${r.int(0, 255)}.${r.int(0, 255)}`,
    ];

    forAll(
      {
        name: "INV-03 private IPv4 + IPv6 embeddings blocked",
        seed: 0x1003,
        trials: 400,
      },
      (rng) => {
        const v4 = rng.pick(privateIpv4Generators)(rng);
        expect(isPrivateIpAddress(v4)).toBe(true);
        // Dotted IPv4-mapped (::ffff:a.b.c.d)
        expect(isPrivateIpAddress(`::ffff:${v4}`)).toBe(true);
        // Hex IPv4-mapped (::ffff:AABB:CCDD)
        const [a, b, c, d] = v4.split(".").map(Number) as [
          number,
          number,
          number,
          number,
        ];
        const hi = ((a << 8) | b).toString(16);
        const lo = ((c << 8) | d).toString(16);
        expect(isPrivateIpAddress(`::ffff:${hi}:${lo}`)).toBe(true);
        // IPv4-translated (::ffff:0:a.b.c.d)
        expect(isPrivateIpAddress(`::ffff:0:${v4}`)).toBe(true);
        // Deprecated IPv4-compatible (::a.b.c.d)
        expect(isPrivateIpAddress(`::${v4}`)).toBe(true);
        // NAT64 well-known prefix (64:ff9b::a.b.c.d)
        expect(isPrivateIpAddress(`64:ff9b::${v4}`)).toBe(true);
        // 6to4 private embedded (2002:AABB:CCDD::1)
        expect(isPrivateIpAddress(`2002:${hi}:${lo}::1`)).toBe(true);

        // Native IPv6 private/reserved blocks
        const hex16 = () => rng.int(0, 0xffff).toString(16);
        const privateV6 = rng.pick([
          "::",
          "::1",
          `fc${rng.int(0, 0xff).toString(16).padStart(2, "0")}:${hex16()}::1`,
          `fd${rng.int(0, 0xff).toString(16).padStart(2, "0")}:${hex16()}::1`,
          `fe80::${hex16()}`,
          `fe80::1%eth0`,
          `febf::1`,
          `fec0::1`,
          `ff02::1`,
          `100::${hex16()}`,
          `2001:db8::${hex16()}`,
          `64:ff9b:1::${hex16()}`,
        ]);
        expect(isPrivateIpAddress(privateV6)).toBe(true);
      },
    );

    // Public IPv4, public IPv4-mapped IPv6, and public IPv6 must NOT be falsely blocked
    const publicV4Samples = [
      "1.1.1.1",
      "8.8.8.8",
      "9.9.9.9",
      "11.0.0.1",
      "100.63.255.254",
      "100.128.0.1",
      "172.15.255.254",
      "172.32.0.1",
      "192.167.255.254",
      "192.169.0.1",
      "198.17.255.254",
      "198.20.0.1",
      "223.255.255.254",
    ];
    forAll(
      { name: "INV-03 public IPs allowed", seed: 0x1004, trials: 200 },
      (rng) => {
        const pubV4 = rng.pick(publicV4Samples);
        expect(isPrivateIpAddress(pubV4)).toBe(false);
        expect(isPrivateIpAddress(`::ffff:${pubV4}`)).toBe(false);
        expect(isPrivateIpAddress(`64:ff9b::${pubV4}`)).toBe(false);

        const pubV6 = rng.pick([
          "2606:4700:4700::1111",
          "2001:4860:4860::8888",
          "2620:fe::fe",
          `2400:${rng.int(1, 0xffff).toString(16)}::1`,
        ]);
        expect(isPrivateIpAddress(pubV6)).toBe(false);
      },
    );
  });

  test("INV-03b: validateOutboundUrl rejects non-http protocols, trailing-dot localhost, and private IP literals", async () => {
    const blockedUrls = [
      "file:///etc/passwd",
      "ftp://1.1.1.1/file",
      "http://localhost./v1",
      "http://sub.localhost./v1",
      "http://metadata.internal./v1",
      "http://127.0.0.1/v1",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/v1",
      "http://[::ffff:127.0.0.1]/v1",
      "http://[::ffff:7f00:1]/v1",
      "http://[64:ff9b::169.254.169.254]/v1",
    ];
    for (const url of blockedUrls) {
      await expect(
        validateOutboundUrl(url, { blockPrivateNetwork: true }),
      ).rejects.toThrow();
    }
    const allowed = await validateOutboundUrl(
      "https://1.1.1.1/v1/chat/completions",
      {
        blockPrivateNetwork: true,
      },
    );
    expect(allowed.hostname).toBe("1.1.1.1");
  });

  test("URL joiners strip trailing slashes and deduplicate /v1 cleanly", () => {
    forAll(
      { name: "joinRelayUrl / joinGeminiUrl", seed: 0x1005, trials: 100 },
      (rng) => {
        const host = `${rng.string(ALPHA_LOWER, 3, 10)}.example.com`;
        const slashes = "/".repeat(rng.int(0, 3));
        const joined = joinRelayUrl(
          `https://${host}/v1${slashes}`,
          "/v1/chat/completions",
        );
        expect(joined).toBe(`https://${host}/v1/chat/completions`);

        const gemBase = rng.pick([
          `https://${host}${slashes}`,
          `https://${host}/v1${slashes}`,
          `https://${host}/v1beta${slashes}`,
        ]);
        const gemSuffix = rng.pick([
          "/models/gemini:generateContent",
          "/v1beta/models/gemini:generateContent",
        ]);
        const gem = joinGeminiUrl(gemBase, gemSuffix);
        expect(gem).toBe(
          `https://${host}/v1beta/models/gemini:generateContent`,
        );
        expect(gem).not.toContain("/v1/v1beta");
        expect(gem).not.toContain("/v1beta/v1beta");
      },
    );
  });

  describe("WireAuditProxy security & lifecycle invariants", () => {
    let upstream: ReturnType<typeof Bun.serve>;
    let proxy: WireAuditProxy;
    let upstreamOrigin: string;
    let lastUpstreamAuth = "";

    beforeAll(async () => {
      upstream = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const url = new URL(req.url);
          lastUpstreamAuth = req.headers.get("authorization") ?? "";
          if (url.pathname === "/v1/redirect") {
            return new Response(null, {
              status: 302,
              headers: { location: "http://169.254.169.254/latest/meta-data" },
            });
          }
          if (url.pathname === "/v1/secret-straddle") {
            const secret = "sk-straddle-boundary-secret-99999";
            return new Response(
              `${"A".repeat(16_375)}${secret}${"B".repeat(500)}`,
              {
                status: 200,
                headers: { "content-type": "text/plain" },
              },
            );
          }
          if (url.pathname === "/v1/slow-sse") {
            let timer: ReturnType<typeof setInterval> | undefined;
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                const enc = new TextEncoder();
                let n = 0;
                controller.enqueue(enc.encode('data: {"n":0}\n\n'));
                timer = setInterval(() => {
                  n += 1;
                  try {
                    controller.enqueue(enc.encode(`data: {"n":${n}}\n\n`));
                  } catch {
                    if (timer) clearInterval(timer);
                  }
                }, 25);
              },
              cancel() {
                if (timer) clearInterval(timer);
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }
          return Response.json({ ok: true });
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

    test("blocks private upstream when blockPrivateNetwork is enabled", async () => {
      const route = proxy.registerRoute({
        runId: "run_ssrf",
        caseId: "case_ssrf",
        upstreamBaseUrl: upstreamOrigin,
        blockPrivateNetwork: true,
      });
      const resp = await fetch(`${route.proxyBaseUrl}/v1/ok`);
      expect(resp.status).toBe(403);
      proxy.unregisterRoute(route.routeId);
    });

    test("intercepts 3xx redirects upstream and returns 502 so downstream callers cannot follow Location", async () => {
      const route = proxy.registerRoute({
        runId: "run_redir",
        caseId: "case_redir",
        upstreamBaseUrl: upstreamOrigin,
      });
      // Default fetch (redirect: follow) must receive 502 and NEVER follow Location!
      const resp = await fetch(`${route.proxyBaseUrl}/v1/redirect`);
      expect(resp.status).toBe(502);
      expect(resp.headers.get("location")).toBeNull();
      const body = (await resp.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe("UPSTREAM_REDIRECT_BLOCKED");
      const ex = proxy.getExchanges("run_redir", "case_redir")[0]!;
      expect(ex.statusCode).toBe(302);
      expect(ex.error).toContain("redirect");
      proxy.unregisterRoute(route.routeId);
    });

    test("redacts secrets straddling the 16KB preview boundary before slicing", async () => {
      const secret = "sk-straddle-boundary-secret-99999";
      const route = proxy.registerRoute({
        runId: "run_straddle",
        caseId: "case_straddle",
        upstreamBaseUrl: upstreamOrigin,
        knownSecrets: [secret],
        traceMode: "compact",
      });
      const resp = await fetch(`${route.proxyBaseUrl}/v1/secret-straddle`);
      await resp.text();
      const ex = proxy.getExchanges("run_straddle", "case_straddle")[0]!;
      expect(ex.responseBodyTruncated).toBe(true);
      expect(ex.responseBodyPreview).not.toContain("straddle-boundary");
      proxy.unregisterRoute(route.routeId);
    });

    test("overrideHeaders injects real credentials in-memory without leaking them in captured wire logs", async () => {
      const realSecret = "sk-in-memory-only-secret-777777";
      const route = proxy.registerRoute({
        runId: "run_override",
        caseId: "case_override",
        upstreamBaseUrl: upstreamOrigin,
        knownSecrets: [realSecret],
        overrideHeaders: {
          authorization: `Bearer ${realSecret}`,
        },
      });
      const resp = await fetch(`${route.proxyBaseUrl}/v1/ok`, {
        headers: { authorization: "Bearer lc-proxy-managed" },
      });
      expect(resp.status).toBe(200);
      expect(lastUpstreamAuth).toBe(`Bearer ${realSecret}`);
      const ex = proxy.getExchanges("run_override", "case_override")[0]!;
      expect(JSON.stringify(ex)).not.toContain(realSecret);
      proxy.unregisterRoute(route.routeId);
    });

    test("marks client-cancelled SSE streams as abortedByClient with no false error", async () => {
      const route = proxy.registerRoute({
        runId: "run_abort",
        caseId: "case_abort",
        upstreamBaseUrl: upstreamOrigin,
      });
      const ac = new AbortController();
      const resp = await fetch(`${route.proxyBaseUrl}/v1/slow-sse`, {
        signal: ac.signal,
      });
      const reader = resp.body!.getReader();
      await reader.read();
      await reader.cancel();
      ac.abort();

      // Wait briefly for proxy stream finalization
      let ex = proxy.getExchanges("run_abort", "case_abort")[0];
      for (let i = 0; i < 20 && !ex; i++) {
        await Bun.sleep(20);
        ex = proxy.getExchanges("run_abort", "case_abort")[0];
      }
      expect(ex).toBeDefined();
      expect(ex?.sseStats?.abortedByClient).toBe(true);
      expect(ex?.error).toBeUndefined();
      proxy.unregisterRoute(route.routeId);
    });
  });
});

test("failure evidence survives preview truncation, compact frame eviction and arbitrary byte boundaries", async () => {
  const { responsePreview } = await import("../src/exchange-builder.ts");
  const enc = new TextEncoder();
  forAll({ seed: 0x310, trials: 36 }, (rng, i) => {
    const failed = i % 2 === 0;
    const payload = {
      text: 'quoted {"error":"not a failure"}' + "x".repeat(17000),
      usage: { prompt_tokens: 20 },
      ...(failed
        ? rng.pick([
            { error: { message: "down" } },
            { status: "failed" },
            { type: "error" },
          ])
        : { error: null }),
    };
    const preview = responsePreview(
      enc.encode(JSON.stringify(payload)),
      [],
      "compact",
    );
    expect(preview.truncated).toBe(true);
    expect(Boolean(preview.hasProtocolError)).toBe(failed);
    const inspector = new SseStreamInspector({
      startedAtMs: 0,
      maxStoredFrames: 1,
    });
    const terminal = failed
      ? rng.pick([
          "event: error\ndata: overloaded",
          'data: {"type":"response.failed"}',
          'data: {"error":{"message":"failed"}}',
          'data: {"type":"response.completed","response":{"status":"cancelled"}}',
        ])
      : 'data: {"type":"response.completed","response":{"error":null}}';
    const bytes = enc.encode(
      ': error\n\ndata: {"text":"中🚀"}\n\n' + terminal + "\n\n",
    );
    for (const chunk of rng.partitionBytes(bytes)) inspector.pushChunk(chunk);
    const result = inspector.finish();
    expect(result.frames).toHaveLength(1);
    expect(Boolean(result.hasProtocolError)).toBe(failed);
  });
});

test("compacting large usage details retains tool input and thinking counts", () => {
  forAll({ seed: 0xb11, trials: 32 }, (rng) => {
    const counts = {
      usageMetadata: { toolUsePromptTokenCount: rng.int(0, 10000) },
      usage: { thinking_tokens: rng.int(0, 10000) },
    };
    const details = "x".repeat(rng.int(512, 4096));
    const raw = JSON.stringify({
      usageMetadata: { ...counts.usageMetadata, details },
      usage: { ...counts.usage, details },
    });
    expect(JSON.parse(extractCompactUsageJson(raw, 256)!)).toEqual(counts);
  });
});

test("SSE dispatch needs data and a blank line, even at EOF or a CRLF split", () => {
  for (const nl of ["\n", "\r", "\r\n"]) {
    for (const tail of ["", nl, nl + nl]) {
      const complete = tail === nl + nl;
      const bytes = new TextEncoder().encode(
        [
          "id: abc",
          "event: error",
          "",
          "id: ignore\0this",
          'data: {"x":"好"}',
          "",
          "data: [DONE]" + tail,
        ].join(nl),
      );
      for (let cut = 0; cut <= bytes.length; cut++) {
        const inspector = new SseStreamInspector({ startedAtMs: 0 });
        inspector.pushChunk(bytes.slice(0, cut), 5);
        inspector.pushChunk(bytes.slice(cut), 9);
        const { frames, stats, hasProtocolError } = inspector.finish();
        expect(hasProtocolError).toBe(false);
        expect(stats.hasDoneSentinel).toBe(complete);
        expect(frames.map((f) => [f.id, f.data])).toEqual([
          ["abc", '{"x":"好"}'],
          ...(complete ? [["abc", "[DONE]"]] : []),
        ]);
      }
    }
  }
});

test("compact and full SSE evidence redact secrets in event names, ids and data", () => {
  const secret = "my-private-event-key";
  for (const uncapped of [false, true]) {
    const inspector = new SseStreamInspector({
      startedAtMs: 0,
      uncapped,
      knownSecrets: [secret],
    });
    inspector.pushChunk(
      new TextEncoder().encode(
        `id: ${secret}\nevent: ${secret}\ndata: {"a":"${secret}"}\n\n`,
      ),
    );
    const { frames } = inspector.finish();
    expect(frames).toHaveLength(1);
    expect(JSON.stringify(frames)).not.toContain(secret);
  }
});

import { expect, test } from "bun:test";
import { abortableSleep } from "@llmcheck/protocols";
import { AuthSchemeSchema } from "@llmcheck/spec";
import {
  AnthropicSdkDriver,
  GeminiSdkDriver,
  OpenAiSdkDriver,
} from "../src/index.ts";

const providers = [
  [
    "openai-chat",
    new OpenAiSdkDriver(),
    "bearer",
    { choices: [{ index: 0, delta: { content: "hello" } }] },
  ],
  [
    "openai-responses",
    new OpenAiSdkDriver(),
    "bearer",
    { type: "response.output_text.delta", delta: "hello" },
  ],
  [
    "anthropic-messages",
    new AnthropicSdkDriver(),
    "x-api-key",
    { type: "message_start", message: { role: "assistant", content: [] } },
  ],
  [
    "gemini-generate",
    new GeminiSdkDriver(),
    "x-goog-api-key",
    {
      candidates: [{ content: { role: "model", parts: [{ text: "hello" }] } }],
    },
  ],
] as const;

for (const [protocol, driver, defaultScheme, firstFrame] of providers) {
  const apiKey = "fixture+test/a?b&c=%23";
  const model = "fixture";
  const context = { runId: "sdk", caseId: protocol, apiKey, model, protocol };
  const prompt = {
    model,
    protocol,
    timeoutMs: 5_000,
    messages: [{ role: "user" as const, content: "ping" }],
  };

  test(`${protocol} SDK sends exactly one credential for each context or request auth scheme`, async () => {
    const expected = {
      bearer: { authorization: `Bearer ${apiKey}` },
      "x-api-key": { "x-api-key": apiKey },
      "api-key": { "api-key": apiKey },
      "x-goog-api-key": { "x-goog-api-key": apiKey },
      "query-key": { key: [apiKey] },
    };
    const received: Pick<Request, "url" | "headers">[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        received.push({
          url: request.url,
          headers: new Headers(request.headers),
        });
        return Response.json(
          { error: { message: "end of probe" } },
          { status: 400 },
        );
      },
    });
    try {
      for (const stream of [false, true]) {
        for (const scheme of [undefined, ...AuthSchemeSchema.options]) {
          const result = await driver.executePrompt(
            {
              ...context,
              proxyBaseUrl: server.url.origin,
              signal: new AbortController().signal,
              authScheme: stream && scheme ? "api-key" : scheme,
            },
            {
              ...prompt,
              stream,
              authScheme: stream ? scheme : undefined,
              headers: { "x-trace": scheme ?? "default" },
            },
          );
          expect(result.statusCode).toBe(400);
          expect(received).toHaveLength(1);
          const request = received.pop()!;
          const params = new URL(request.url).searchParams;
          const credentials: Record<string, unknown> = {};
          for (const name of [
            "authorization",
            "api-key",
            "x-api-key",
            "x-goog-api-key",
          ]) {
            if (request.headers.has(name))
              credentials[name] = request.headers.get(name);
          }
          if (params.has("key")) credentials.key = params.getAll("key");
          expect(credentials).toEqual(expected[scheme ?? defaultScheme]);
          expect(request.headers.get("x-trace")).toBe(scheme ?? "default");
          if (stream && protocol === "gemini-generate")
            expect(params.get("alt")).toBe("sse");
        }
      }
    } finally {
      await server.stop(true);
    }
  });

  for (const stream of [false, true]) {
    test(`${protocol} SDK deadline aborts a stalled ${stream ? "SSE body" : "request before headers"} without cancelling its parent`, async () => {
      let requests = 0;
      let connection: AbortSignal | undefined;
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          requests++;
          connection = request.signal;
          if (!stream) {
            await abortableSleep(1_000, connection);
            return new Response(null, { status: 503 });
          }
          // Send a real SDK event, then leave the response open.
          const event =
            "type" in firstFrame ? `event: ${firstFrame.type}\n` : "";
          const chunk = `${event}data: ${JSON.stringify(firstFrame)}\n\n`;
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(chunk));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      });
      try {
        const parent = AbortSignal.timeout(1_000);
        const response = await driver.executePrompt(
          { ...context, proxyBaseUrl: server.url.origin, signal: parent },
          { ...prompt, stream, timeoutMs: 80 },
        );
        expect(requests).toBe(1);
        // Detect drivers that time out locally but leave the HTTP request running.
        await abortableSleep(500, connection);
        expect(connection?.aborted).toBe(true);
        expect(parent.aborted).toBe(false);
        expect(response).toMatchObject({
          protocol,
          ok: false,
          aborted: true,
          statusCode: 499,
          errorBody: { message: "Request timeout" },
        });
      } finally {
        await server.stop(true);
      }
    });
  }

  test(`${protocol} SDK honours an in-flight parent cancellation and sends no requests after cancellation`, async () => {
    const parent = new AbortController();
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests++;
        parent.abort(new Error("Run cancelled"));
        return new Response(null, { status: 503 });
      },
    });
    try {
      for (const stream of [false, true]) {
        const response = await driver.executePrompt(
          {
            ...context,
            proxyBaseUrl: server.url.origin,
            signal: parent.signal,
          },
          { ...prompt, stream },
        );
        expect(response).toMatchObject({
          protocol,
          ok: false,
          aborted: true,
          statusCode: 499,
          errorBody: { message: "Run cancelled" },
        });
      }
      expect(requests).toBe(1);
    } finally {
      await server.stop(true);
    }
  });
}

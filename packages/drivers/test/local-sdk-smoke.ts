// Opt-in check. Requires all optional SDKs. No external credentials or model endpoints.
import {
  PiAgentDriver,
  CodeBuddySdkDriver,
  ClaudeAgentSdkDriver,
  CodexSdkDriver,
  OpenAiSdkDriver,
  AnthropicSdkDriver,
  GeminiSdkDriver,
} from "../src/index.ts";
function sse(
  frames: Array<{ type?: string; [key: string]: unknown }>,
  named = true,
) {
  return new Response(
    frames
      .map(
        (x) =>
          (named && x.type ? "event: " + x.type + "\n" : "") +
          "data: " +
          JSON.stringify(x) +
          "\n\n",
      )
      .join("") + (named ? "" : "data: [DONE]\n\n"),
    { headers: { "content-type": "text/event-stream" } },
  );
}
const paths: string[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(r) {
    const b = await r.json();
    const path = new URL(r.url).pathname;
    paths.push(path);
    const usage = { input_tokens: 7, output_tokens: 2, total_tokens: 9 };
    if (path.endsWith("/responses")) {
      const item = {
        id: "msg_test",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "PONG", annotations: [] }],
      };
      const resp = {
        id: "resp_test",
        object: "response",
        model: b.model,
        output: [],
        created_at: 1,
        status: "in_progress",
      };
      return sse([
        { type: "response.created", response: resp },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...item, content: [], status: "in_progress" },
        },
        {
          type: "response.content_part.added",
          output_index: 0,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        },
        {
          type: "response.output_text.delta",
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          delta: "PONG",
        },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: { ...resp, output: [item], status: "completed", usage },
        },
      ]);
    }
    if (path.endsWith("/messages")) {
      const m = {
        id: "msg_test",
        type: "message",
        usage: { input_tokens: 7, output_tokens: 0 },
        model: b.model,
        role: "assistant",
        content: [],
        stop_reason: null,
        stop_sequence: null,
      };
      if (!b.stream)
        return Response.json({
          ...m,
          content: [{ type: "text", text: "PONG" }],
          stop_reason: "end_turn",
          usage,
        });
      return sse([
        { type: "message_start", message: m },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "PONG" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 2 },
        },
        { type: "message_stop" },
      ]);
    }
    if (
      path.startsWith("/v1beta/models/") &&
      path.endsWith(":streamGenerateContent")
    )
      return sse([
        {
          candidates: [
            {
              index: 0,
              content: { role: "model", parts: [{ text: "PONG" }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 7,
            candidatesTokenCount: 2,
            totalTokenCount: 9,
          },
        },
      ]);
    if (!path.endsWith("chat/completions"))
      return Response.json({ error: "unexpected path" }, { status: 400 });
    const msg = {
      id: "chatcmpl_mock",
      created: 1,
      model: b.model,
      object: "chat.completion.chunk",
    };
    const delta = { role: "assistant", content: "PONG" };
    return sse(
      [
        { ...msg, choices: [{ index: 0, delta, finish_reason: null }] },
        {
          ...msg,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
        },
      ],
      false,
    );
  },
});
const expectedPath = {
  "openai-chat": "/v1/chat/completions",
  "openai-responses": "/v1/responses",
  "anthropic-messages": "/v1/messages",
  "gemini-generate": "/v1beta/models/fixture-chat:streamGenerateContent",
};
let failures = 0;
try {
  for (const driver of [
    new PiAgentDriver(),
    new OpenAiSdkDriver(),
    new AnthropicSdkDriver(),
    new GeminiSdkDriver(),
    new CodeBuddySdkDriver(),
    new ClaudeAgentSdkDriver(),
    new CodexSdkDriver(),
  ]) {
    for (const protocol of driver.supportedProtocols) {
      const ctx = {
        runId: "mock" + Date.now(),
        caseId: driver.id,
        protocol,
        proxyBaseUrl: server.url.origin,
        model: "fixture-chat",
        signal: AbortSignal.timeout(30000),
        apiKey: "dummy",
      };
      paths.length = 0;
      try {
        const r = await driver.executePrompt(ctx, {
          protocol,
          model: ctx.model,
          stream: true,
          maxTokens: 128,
          messages: [{ role: "user", content: "Reply only PONG." }],
        });
        const pass =
          r.ok &&
          r.text === "PONG" &&
          r.usage.inputTokens === 7 &&
          r.usage.outputTokens === 2 &&
          paths.includes(expectedPath[protocol]);
        console.log(driver.id, protocol, pass ? "PASS" : "FAIL", paths);
        if (!pass) failures++;
      } catch (err) {
        console.error(
          driver.id,
          protocol,
          err instanceof Error ? err.message : "SDK failed",
        );
        failures++;
      }
    }
  }
} finally {
  server.stop(true);
}
if (failures) process.exitCode = 1;

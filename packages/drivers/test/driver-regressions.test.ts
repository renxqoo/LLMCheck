import {
  chmodSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, spyOn, test } from "bun:test";
import { ALPHA_LOWER, forAllAsync } from "@llmcheck/spec/testing";
import { mergeUsage as protocolMergeUsage } from "@llmcheck/protocols";
import {
  CodeBuddySdkDriver,
  DriverRegistry,
  mergeUsage,
  OpenAiSdkDriver,
  PiAgentDriver,
  readSdkEvents,
  type DriverExecutionContext,
  type ExecutionDriver,
} from "../src/index.ts";

function makeBaseContext(
  overrides: Partial<DriverExecutionContext> = {},
): DriverExecutionContext {
  return {
    runId: "run_reg",
    caseId: "case_reg",
    protocol: "openai-chat",
    proxyBaseUrl: "http://127.0.0.1:4567",
    apiKey: "sk-test-secret",
    model: "gpt-5",
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("@llmcheck/drivers bugfix regressions", () => {
  test("Bug 1: OpenAI streaming TTFT ignores leading empty metadata chunks (content: '' / null)", async () => {
    const delayMs = 80;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          async start(controller) {
            const send = (payload: unknown) => {
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
              );
            };
            const base = {
              id: "chatcmpl-ttft",
              object: "chat.completion.chunk",
              created: 1,
              model: "gpt-5",
            };
            // Empty role/metadata frames before any actual token output
            send({
              ...base,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "" },
                  finish_reason: null,
                },
              ],
            });
            send({
              ...base,
              choices: [
                {
                  index: 0,
                  delta: { content: null },
                  finish_reason: null,
                },
              ],
            });

            await Bun.sleep(delayMs);

            send({
              ...base,
              choices: [
                {
                  index: 0,
                  delta: { content: "Hi" },
                  finish_reason: null,
                },
              ],
            });
            send({
              ...base,
              choices: [
                {
                  index: 0,
                  delta: {},
                  finish_reason: "stop",
                },
              ],
            });
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    try {
      const res = await new OpenAiSdkDriver().executePrompt(
        makeBaseContext({
          protocol: "openai-chat",
          proxyBaseUrl: server.url.origin,
        }),
        {
          protocol: "openai-chat",
          model: "gpt-5",
          stream: true,
          messages: [{ role: "user", content: "Say Hi" }],
        },
      );
      expect(res.ok).toBe(true);
      expect(res.text).toBe("Hi");
      expect(res.ttftMs).toBeDefined();
      expect(res.ttftMs!).toBeGreaterThanOrEqual(65);
    } finally {
      server.stop(true);
    }
  });

  test("Bug 2: malformed Pi tool arguments never corrupt other calls in a replayed turn", async () => {
    await forAllAsync(
      { name: "Pi tool argument isolation", seed: 0x3102, trials: 64 },
      async (rng) => {
        const valid = {
          city: rng.string(ALPHA_LOWER, 1, 12),
          extra: rng.jsonValue(),
        };
        const json = JSON.stringify(valid);
        const calls = rng.shuffle([
          { id: "valid", raw: json, expected: valid },
          { id: "truncated", raw: json.slice(0, -1), expected: {} },
          {
            id: "non-object",
            raw: rng.pick(["null", "1", "true", "[" + json + "]"]),
            expected: {},
          },
        ]);
        const driver = new PiAgentDriver(async (pkg) => {
          if (pkg !== "@mariozechner/pi-ai") return null;
          return {
            async complete(
              _model: unknown,
              context: {
                messages: {
                  role: string;
                  content: { type: string; id?: string; arguments?: unknown }[];
                }[];
              },
            ) {
              const assistant = context.messages.find(
                (m) => m.role === "assistant",
              );
              const replayed = assistant?.content
                .filter((block) => block.type === "toolCall")
                .map((call) => [call.id, call.arguments]);
              expect(replayed).toEqual(
                calls.map(({ id, expected }) => [id, expected]),
              );
              return { content: [{ type: "text", text: "Recovered cleanly" }] };
            },
          };
        });
        const res = await driver.executePrompt(makeBaseContext(), {
          protocol: "openai-chat",
          model: "gpt-5",
          messages: [
            { role: "user", content: "Run tools" },
            {
              role: "assistant",
              content: "",
              toolCalls: calls.map(({ id, raw }) => ({
                id,
                name: "lookup",
                argumentsRaw: raw,
                jsonValid: id === "valid",
              })),
            },
            ...calls.map(({ id }) => ({
              role: "tool" as const,
              toolCallId: id,
              toolName: "lookup",
              content: id === "valid" ? '{"temp":22}' : '{"error":"bad args"}',
            })),
          ],
        });
        expect(res.ok).toBe(true);
        expect(res.text).toBe("Recovered cleanly");
      },
    );
  });

  test("Bug 3: CodeBuddySdkDriver CLI fallback injects CODEBUDDY_CONFIG_DIR and CODEBUDDY_API_KEY", async () => {
    const outerTmp = join(
      tmpdir(),
      `rp-cb-cli-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(outerTmp, { recursive: true });
    const canonicalTmp = realpathSync(outerTmp);
    const binDir = join(canonicalTmp, "bin");
    const sandboxesDir = join(canonicalTmp, "sandboxes");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(sandboxesDir, { recursive: true });

    const fakeBin = join(binDir, "codebuddy");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        'MODELS_EXISTS="no"',
        'if [ -n "$CODEBUDDY_CONFIG_DIR" ] && [ -f "$CODEBUDDY_CONFIG_DIR/models.json" ]; then MODELS_EXISTS="yes"; fi',
        'printf \'{"configDir":"%s","apiKey":"%s","disableTraffic":"%s","cwd":"%s","modelsExists":"%s"}\\n\' \\',
        '  "$CODEBUDDY_CONFIG_DIR" \\',
        '  "$CODEBUDDY_API_KEY" \\',
        '  "$CODEBUDDY_DISABLE_NONESSENTIAL_TRAFFIC" \\',
        '  "$(pwd)" \\',
        '  "$MODELS_EXISTS"',
      ].join("\n") + "\n",
      "utf8",
    );
    chmodSync(fakeBin, 0o755);

    const whichSpy = spyOn(Bun, "which").mockImplementation((cmd) =>
      cmd === "codebuddy" ? fakeBin : null,
    );
    try {
      const driver = new CodeBuddySdkDriver(async () => null);
      const res = await driver.executeLongTask(
        makeBaseContext({
          sandboxesDir,
          proxyBaseUrl: "http://127.0.0.1:18080",
        }),
        {
          template: "long-output",
          steps: 1,
          contextPressureTokens: 0,
          thinkingEnabled: false,
          thinkingEffort: "none",
          thinkingBudgetTokens: 1024,
          stepTimeoutMs: 5000,
        },
      );

      expect(res.stepsExecuted).toBe(1);
      expect(res.steps[0]?.action).toBe("codebuddy_cli_headless");
      expect(res.steps[0]?.ok).toBe(true);

      const output = res.artifact?.turns[0]?.content ?? "";
      const observed = JSON.parse(output) as {
        configDir: string;
        apiKey: string;
        disableTraffic: string;
        cwd: string;
        modelsExists: string;
      };
      expect(observed.cwd.startsWith(sandboxesDir)).toBe(true);
      expect(observed.configDir).toBe(join(observed.cwd, ".codebuddy"));
      expect(observed.apiKey).toBe("lc-proxy-managed");
      expect(observed.disableTraffic).toBe("1");
      expect(observed.modelsExists).toBe("yes");
    } finally {
      whichSpy.mockRestore();
      rmSync(outerTmp, { recursive: true, force: true });
    }
  });

  test("Bug 1: SDK TTFT falls inside the first non-empty output frame, regardless of empty metadata", async () => {
    await forAllAsync(
      { name: "SDK first output timing", seed: 0x3101, trials: 80 },
      async (rng) => {
        const frame = (delta: object, finish_reason: string | null = null) => ({
          choices: [{ index: 0, delta, finish_reason }],
        });
        const metadata = Array.from({ length: rng.int(1, 12) }, () =>
          frame(
            rng.pick([
              {},
              { role: "assistant" },
              { content: null },
              { content: "" },
              { reasoning_content: "" },
              { tool_calls: [] },
            ]),
          ),
        );
        const token = rng.string(ALPHA_LOWER, 1, 12);
        const first = rng.pick([
          undefined,
          { content: token },
          { reasoning: token },
          { reasoning_content: token },
          {
            tool_calls: [
              {
                index: 0,
                id: "call",
                function: { name: token, arguments: "{}" },
              },
            ],
          },
        ]);
        const startedAt = performance.now();
        let before = 0;
        let after = 0;
        async function* events() {
          yield* metadata;
          if (first) {
            before = performance.now() - startedAt;
            yield frame(first);
            after = performance.now() - startedAt;
            if (!("tool_calls" in first)) yield frame({ content: "tail" });
          }
          yield frame(
            {},
            first && "tool_calls" in first ? "tool_calls" : "stop",
          );
        }
        const res = await readSdkEvents(events(), makeBaseContext(), startedAt);
        expect(res.ok).toBe(true);
        if (first) {
          expect(res.ttftMs).toBeGreaterThanOrEqual(before);
          expect(res.ttftMs).toBeLessThanOrEqual(after);
          if ("content" in first) expect(res.text).toBe(token + "tail");
          if ("reasoning" in first || "reasoning_content" in first)
            expect(res.thinkingText).toBe(token);
          if ("tool_calls" in first) expect(res.toolCalls[0]?.name).toBe(token);
        } else {
          expect(res.ttftMs).toBeUndefined();
          expect(res.text).toBe("");
        }
      },
    );
  });

  test("DriverRegistry.register() supports extending and overriding drivers while preserving defaults", async () => {
    const registry = new DriverRegistry({ optionalLoader: async () => null });
    const initialCount = registry.all().length;
    expect(initialCount).toBeGreaterThanOrEqual(8);

    const customDriver: ExecutionDriver = {
      id: "pi-agent",
      kind: "agent-sdk",
      supportedProtocols: ["openai-chat"],
      async checkAvailability() {
        return {
          id: "pi-agent",
          kind: "agent-sdk",
          available: true,
          version: "custom-override-1.0",
          supportedProtocols: ["openai-chat"],
        };
      },
      async executePrompt(ctx) {
        return {
          protocol: ctx.protocol,
          statusCode: 200,
          ok: true,
          text: "from-registered-driver",
          toolCalls: [],
          usage: {},
          rawBodyText: "from-registered-driver",
          headers: {},
          totalMs: 1,
          aborted: false,
        };
      },
    };

    registry.register(customDriver);
    expect(registry.all().length).toBe(initialCount);
    expect(registry.get("pi-agent")).toBe(customDriver);

    const avail = await registry.listAvailability();
    const piAvail = avail.find((a) => a.id === "pi-agent");
    expect(piAvail).toMatchObject({
      available: true,
      version: "custom-override-1.0",
      supportedProtocols: ["openai-chat"],
    });

    const resp = await registry
      .get("pi-agent")
      .executePrompt(makeBaseContext(), {
        protocol: "openai-chat",
        model: "gpt-5",
        messages: [{ role: "user", content: "ping" }],
      });
    expect(resp.text).toBe("from-registered-driver");
  });

  test("re-exports canonical mergeUsage directly from @llmcheck/protocols", () => {
    expect(mergeUsage).toBe(protocolMergeUsage);
  });

  test("agentMeter + sumUsage avoids 2x totalTokens when assistant turns omit totalTokens before cumulative result", async () => {
    const { agentMeter, sumUsage } =
      await import("../src/shared/agent-helpers.ts");
    const meter = agentMeter("Claude agent", "anthropic-messages");
    let acc = {};
    acc = sumUsage(
      acc,
      meter({
        type: "assistant",
        message: { usage: { input_tokens: 100, output_tokens: 20 } },
      }),
      "anthropic-messages",
    );
    acc = sumUsage(
      acc,
      meter({
        type: "result",
        subtype: "success",
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
      }),
      "anthropic-messages",
    );
    expect(acc).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
    });
  });
});

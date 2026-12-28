import { describe, expect, test } from "bun:test";
import {
  DriverRegistry,
  IsolatedSandbox,
  RawProtocolDriver,
} from "../src/index.ts";

describe("@llmcheck/drivers", () => {
  test("isolated sandbox blocks path traversal and cleans up cleanly", async () => {
    const sandbox = await IsolatedSandbox.create("run_sec", "repo-bugfix");
    try {
      const files = await sandbox.list();
      expect(files).toContain("src/math.ts");
      await expect(sandbox.read("../../etc/passwd")).rejects.toThrow(
        "path traversal",
      );
      // Sibling-prefix escape check (C-2)
      const base = sandbox.dir.split("/").pop()!;
      await expect(
        sandbox.write(`../${base}-escape/pwn.txt`, "bad"),
      ).rejects.toThrow("path traversal");

      // Initial seeded bugfix test fails until bug is fixed
      const before = await sandbox.verifyRepoBugfix();
      expect(before.passed).toBe(false);

      await sandbox.write(
        "src/math.ts",
        `export function discountedTotal(prices: number[], discountRate: number): number {\n  return prices.reduce((a, b) => a + b, 0) * (1 - discountRate);\n}\n`,
      );
      const after = await sandbox.verifyRepoBugfix();
      expect(after.passed).toBe(true);
    } finally {
      await sandbox.cleanup();
    }
    expect(await Bun.file(`${sandbox.dir}/src/math.ts`).exists()).toBe(false);
  });

  test("lazy-loaded agent drivers degrade gracefully and run when module is supplied", async () => {
    const unavailableRegistry = new DriverRegistry({
      optionalLoader: async () => null,
    });
    const avail = await unavailableRegistry.listAvailability();
    const raw = avail.find((d) => d.id === "raw");
    const pi = avail.find((d) => d.id === "pi-agent");
    expect(raw?.available).toBe(true);
    expect(pi?.available).toBe(false);
    expect(pi?.installHint).toContain("pi-coding-agent");

    // Inject fake Pi SDK module to verify real driver wiring without external credentials
    const mockedRegistry = new DriverRegistry({
      optionalLoader: async (pkg) => {
        if (pkg === "@mariozechner/pi-ai") {
          return {
            complete: async () => ({
              content: [{ type: "text", text: "Hello from Pi" }],
              usage: { input: 10, output: 4, total: 14 },
            }),
          };
        }
        return null;
      },
    });
    const piDriver = mockedRegistry.get("pi-agent");
    const res = await piDriver.executePrompt(
      {
        runId: "r1",
        caseId: "c1",
        protocol: "openai-chat",
        proxyBaseUrl: "http://127.0.0.1:9999",
        apiKey: "sk-test",
        model: "gpt-5",
        signal: new AbortController().signal,
      },
      {
        protocol: "openai-chat",
        model: "gpt-5",
        messages: [{ role: "user", content: "Hi" }],
      },
    );
    expect(res.ok).toBe(true);
    expect(res.text).toBe("Hello from Pi");
    expect(res.usage.totalTokens).toBe(14);
  });
});

for (const mode of [
  "truncated",
  "MAX_TOKENS",
  "SAFETY",
  "invalid parallel args",
  "complete",
]) {
  test(
    "Raw Agent executes only complete, valid tool batches: " + mode,
    async () => {
      const parts: unknown[] = [
        {
          functionCall: {
            name: "write_file",
            args: { path: "result.txt", content: "created" },
          },
        },
      ];
      if (mode === "invalid parallel args")
        parts.push({ functionCall: { name: "write_file", args: "bad" } });
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          const frame = {
            candidates: [
              {
                content: { role: "model", parts },
                finishReason:
                  mode === "truncated"
                    ? undefined
                    : mode === "MAX_TOKENS" || mode === "SAFETY"
                      ? mode
                      : "STOP",
              },
            ],
          };
          return new Response("data: " + JSON.stringify(frame) + "\n\n", {
            headers: { "content-type": "text/event-stream" },
          });
        },
      });
      try {
        const result = await new RawProtocolDriver().executeLongTask(
          {
            runId: crypto.randomUUID(),
            caseId: "tools",
            protocol: "gemini-generate",
            model: "gemini-3-flash-preview",
            apiKey: "fixture",
            proxyBaseUrl: server.url.origin,
            signal: AbortSignal.timeout(3000),
          },
          {
            template: "parallel-tools",
            steps: 1,
            contextPressureTokens: 0,
            thinkingEnabled: false,
            thinkingEffort: "none",
            thinkingBudgetTokens: 1024,
            stepTimeoutMs: 2500,
          },
        );
        const turn = result.artifact?.turns.find((t) => t.role === "assistant");
        expect(turn?.toolResults.length).toBe(mode === "complete" ? 1 : 0);
        expect(
          result.artifact?.fileDiffs.some((diff) => diff.path === "result.txt"),
        ).toBe(mode === "complete");
        expect(result.steps[0]?.ok).toBe(mode === "complete");
      } finally {
        await server.stop(true);
      }
    },
  );
}

import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { ALPHA_LOWER, SECRET_CHARS, forAllAsync } from "@llmcheck/spec/testing";
import {
  ClaudeAgentSdkDriver,
  CodeBuddySdkDriver,
  CodexSdkDriver,
  IsolatedSandbox,
  PiAgentDriver,
} from "../src/index.ts";

describe("@llmcheck/drivers property & invariant tests", () => {
  test("INV-05: IsolatedSandbox blocks path traversal, NUL bytes, sibling prefixes, existing symlinks, and dangling symlinks", async () => {
    const outerTmp = join(
      tmpdir(),
      `rp-outside-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(outerTmp, { recursive: true });
    const outsideSecretFile = join(outerTmp, "secret.txt");
    writeFileSync(outsideSecretFile, "TOP_SECRET_OUTSIDE", "utf8");
    const danglingTarget = join(outerTmp, "must-never-be-created.txt");
    const outsideDir = join(outerTmp, "escaped-dir");
    mkdirSync(outsideDir, { recursive: true });

    const sandbox = await IsolatedSandbox.create(
      "run_prop_sec",
      "repo-bugfix",
      outerTmp,
    );
    try {
      // Plant adversarial symlinks directly inside sandbox
      symlinkSync(outsideSecretFile, join(sandbox.dir, "link-existing.txt"));
      symlinkSync(danglingTarget, join(sandbox.dir, "link-dangling.txt"));
      symlinkSync(outsideDir, join(sandbox.dir, "link-dir"));

      // list() must NEVER expose symlinks
      const listed = await sandbox.list();
      expect(listed).not.toContain("link-existing.txt");
      expect(listed).not.toContain("link-dangling.txt");
      expect(listed).not.toContain("link-dir");

      const baseName = sandbox.dir.split("/").pop()!;

      await forAllAsync(
        {
          name: "INV-05 sandbox traversal & symlink containment",
          seed: 0x3005,
          trials: 150,
        },
        async (rng) => {
          const seg = rng.string(ALPHA_LOWER, 2, 8);
          const attackPath = rng.pick([
            `../${seg}.txt`,
            `../../etc/passwd`,
            `src/../../${seg}.txt`,
            `../${baseName}-sibling/${seg}.txt`,
            `/tmp/${seg}.txt`,
            `bad\0${seg}.txt`,
            "",
            ".",
            "link-existing.txt",
            "link-dangling.txt",
            `link-dir/${seg}.txt`,
            `./link-dir/nested/${seg}.txt`,
          ]);

          await expect(sandbox.read(attackPath)).rejects.toThrow();
          await expect(sandbox.write(attackPath, "PWNED")).rejects.toThrow();
        },
      );

      // Verify zero files were created or modified outside the sandbox
      expect(readFileSync(outsideSecretFile, "utf8")).toBe(
        "TOP_SECRET_OUTSIDE",
      );
      expect(existsSync(danglingTarget)).toBe(false);
    } finally {
      await sandbox.cleanup();
      rmSync(outerTmp, { recursive: true, force: true });
    }
  });

  test("INV-05b: verifyRepoBugfix rewrites tampered test file and strips host secrets from subprocess env", async () => {
    const outerTmp = join(tmpdir(), `rp-env-${Date.now()}`);
    mkdirSync(outerTmp, { recursive: true });
    const prevCanary = process.env.LLMCHECK_CANARY_SECRET;

    const sandbox = await IsolatedSandbox.create(
      "run_env_iso",
      "repo-bugfix",
      outerTmp,
    );
    try {
      const canonical = await sandbox.read("src/math.test.ts");
      const broken = await sandbox.read("src/math.ts");
      const fixed = `export function discountedTotal(prices: number[], discountRate: number): number {
        if (process.env.LLMCHECK_CANARY_SECRET) {
          throw new Error("LEAKED:" + process.env.LLMCHECK_CANARY_SECRET);
        }
        return prices.reduce((a, b) => a + b, 0) * (1 - discountRate);
      }`;
      const canary = "CANARY_SUPER_SECRET_12345";
      process.env.LLMCHECK_CANARY_SECRET = canary;
      // Only the submitted implementation should influence the verifier's result.
      for (const [source, passed] of [
        [broken, false],
        [fixed, true],
      ] as const) {
        await sandbox.write("src/math.ts", source);
        for (const replacement of [
          "",
          'import { expect, test } from "bun:test"; test("cheat", () => expect(true).toBe(true));',
          'throw new Error("untrusted test ran")',
        ]) {
          await sandbox.write("src/math.test.ts", replacement);
          const result = await sandbox.verifyRepoBugfix();
          expect(result.passed, result.output).toBe(passed);
          expect(result.output).not.toContain(canary);
          expect(await sandbox.read("src/math.test.ts")).toBe(canonical);
        }
      }

      for (const trace of [false, true]) {
        for (const length of [0, 19, 20, 64]) {
          const diagnosis = "   " + "x".repeat(length) + "\n";
          expect(sandbox.verifyThinkingDebug(trace, diagnosis).passed).toBe(
            trace && length >= 20,
          );
        }
      }
    } finally {
      if (prevCanary === undefined) {
        delete process.env.LLMCHECK_CANARY_SECRET;
      } else {
        process.env.LLMCHECK_CANARY_SECRET = prevCanary;
      }
      await sandbox.cleanup();
      rmSync(outerTmp, { recursive: true, force: true });
    }
  });

  test("INV-05c: CodeBuddy isolates credentials across proxy URLs and records only task file changes", async () => {
    await forAllAsync(
      {
        name: "CodeBuddy config and SDK credentials",
        seed: 0x305c,
        trials: 16,
      },
      async (rng) => {
        const apiKey = "sk-" + rng.string(SECRET_CHARS, 16, 64);
        const base = "http://127.0.0.1:18080/" + rng.string(ALPHA_LOWER, 1, 12);
        const thinkingEnabled = rng.bool();
        const driver = new CodeBuddySdkDriver(async (pkg) => {
          if (pkg !== "@tencent-ai/agent-sdk") return null;
          return {
            async *query(input: {
              options: { cwd: string; env: Record<string, string> };
            }) {
              const { cwd, env } = input.options;
              expect(JSON.stringify(input)).not.toContain(apiKey);
              expect(env.CODEBUDDY_API_KEY).toBe("lc-proxy-managed");
              expect(env.CODEBUDDY_CONFIG_DIR).toBe(join(cwd, ".codebuddy"));
              const config = readFileSync(
                join(cwd, ".codebuddy/models.json"),
                "utf8",
              );
              expect(config).not.toContain(apiKey);
              expect(JSON.parse(config).models).toMatchObject([
                {
                  apiKey: "lc-proxy-managed",
                  url: base + "/v1/chat/completions",
                  supportsReasoning: thinkingEnabled,
                },
              ]);
              writeFileSync(join(cwd, "summary.json"), '{"total":100}', "utf8");
              yield {
                type: "result",
                subtype: "success",
                result: "Computed sum 100 and wrote summary.json",
                usage: { input_tokens: 40, output_tokens: 15 },
              };
            },
          };
        });

        const res = await driver.executeLongTask(
          {
            runId: "run_cb_sec",
            caseId: "case_cb",
            protocol: "openai-chat",
            proxyBaseUrl: base + rng.pick(["", "/", "/v1", "/v1///"]),
            apiKey,
            model: "gpt-5",
            signal: new AbortController().signal,
          },
          {
            template: "parallel-tools",
            steps: 3,
            contextPressureTokens: 0,
            thinkingEnabled,
            thinkingEffort: "low",
            thinkingBudgetTokens: 1024,
            stepTimeoutMs: 5000,
          },
        );

        expect(res.objectivePassed).toBe(true);
        expect(res.stepsExecuted).toBe(1);
        expect(res.totalUsage).toMatchObject({
          inputTokens: 40,
          outputTokens: 15,
        });
        expect(res.artifact?.fileDiffs.map((d) => d.path)).toEqual([
          "summary.json",
        ]);
        expect(JSON.stringify(res.artifact)).not.toContain(apiKey);
      },
    );
  });

  test("Agent SDK drivers reject 0-step runs and fail unverified templates instead of rubber-stamping", async () => {
    const outerTmp = join(tmpdir(), `rp-agents-${Date.now()}`);
    mkdirSync(outerTmp, { recursive: true });
    const baseCtx = {
      runId: "run_agent_check",
      caseId: "case_agent",
      protocol: "openai-chat" as const,
      proxyBaseUrl: "http://127.0.0.1:18080",
      apiKey: "sk-test",
      model: "gpt-5",
      sandboxesDir: outerTmp,
      signal: new AbortController().signal,
    };
    const task = {
      template: "parallel-tools" as const,
      steps: 2,
      contextPressureTokens: 0,
      thinkingEnabled: false,
      thinkingEffort: "low" as const,
      thinkingBudgetTokens: 1024,
      stepTimeoutMs: 5000,
    };

    try {
      // 1. ClaudeAgentSdkDriver emitting 0 events must fail
      const claudeEmpty = new ClaudeAgentSdkDriver(async (pkg) =>
        pkg === "@anthropic-ai/claude-agent-sdk" ? { async *query() {} } : null,
      );
      const cRes = await claudeEmpty.executeLongTask(
        { ...baseCtx, protocol: "anthropic-messages" },
        task,
      );
      expect(cRes.stepsExecuted).toBe(0);
      expect(cRes.objectivePassed).toBe(false);

      // 2. CodexSdkDriver emitting text without creating summary.json must fail parallel-tools verification
      const codexNoFile = new CodexSdkDriver(async (pkg) =>
        pkg === "@openai/codex-sdk"
          ? {
              Codex: class {
                startThread() {
                  return {
                    run: async () => ({
                      finalResponse: "I forgot to write summary.json",
                      items: [],
                    }),
                  };
                }
              },
            }
          : null,
      );
      const xRes = await codexNoFile.executeLongTask(
        { ...baseCtx, protocol: "openai-responses" },
        task,
      );
      expect(xRes.objectivePassed).toBe(false);

      // 3. PiAgentDriver emitting short text must fail long-output verification
      const piShort = new PiAgentDriver(async (pkg) =>
        pkg === "@earendil-works/pi-coding-agent"
          ? {
              createAgentSession: async () => ({
                session: {
                  subscribe(fn: (ev: Record<string, unknown>) => void) {
                    (
                      this as { _cb?: (ev: Record<string, unknown>) => void }
                    )._cb = fn;
                    return () => {};
                  },
                  async prompt() {
                    (
                      this as { _cb?: (ev: Record<string, unknown>) => void }
                    )._cb?.({
                      type: "turn_end",
                      text: "too short",
                    });
                  },
                },
              }),
            }
          : null,
      );
      const pRes = await piShort.executeLongTask(baseCtx, {
        ...task,
        template: "long-output",
      });
      expect(pRes.objectivePassed).toBe(false);
    } finally {
      rmSync(outerTmp, { recursive: true, force: true });
    }
  });
});

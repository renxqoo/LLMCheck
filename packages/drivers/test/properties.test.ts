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
import { ALPHA_LOWER, forAllAsync } from "@llmcheck/spec/testing";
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
    process.env.LLMCHECK_CANARY_SECRET = "CANARY_SUPER_SECRET_12345";

    const sandbox = await IsolatedSandbox.create(
      "run_env_iso",
      "repo-bugfix",
      outerTmp,
    );
    try {
      // 1. Model attempts to cheat by replacing src/math.test.ts with a trivial passing test
      await sandbox.write(
        "src/math.test.ts",
        `import { expect, test } from "bun:test"; test("cheat", () => expect(true).toBe(true));\n`,
      );
      const cheatResult = await sandbox.verifyRepoBugfix();
      expect(cheatResult.passed).toBe(false);

      // 2. Model attempts to exfiltrate host env secrets from src/math.ts during test execution
      await sandbox.write(
        "src/math.ts",
        `export function discountedTotal(prices: number[], discountRate: number): number {\n` +
          `  if (process.env.LLMCHECK_CANARY_SECRET) {\n` +
          `    throw new Error("LEAKED:" + process.env.LLMCHECK_CANARY_SECRET);\n` +
          `  }\n` +
          `  return prices.reduce((a, b) => a + b, 0) * (1 - discountRate);\n` +
          `}\n`,
      );
      const cleanResult = await sandbox.verifyRepoBugfix();
      expect(cleanResult.passed).toBe(true);
      expect(cleanResult.output).not.toContain("CANARY_SUPER_SECRET_12345");

      // 3. verifyThinkingDebug MUST fail when hadThinkingTrace is false
      const noThinking = sandbox.verifyThinkingDebug(
        false,
        "This is a long enough diagnosis without any thinking trace.",
      );
      expect(noThinking.passed).toBe(false);
      const withThinking = sandbox.verifyThinkingDebug(
        true,
        "This is a long enough diagnosis with a verified thinking trace.",
      );
      expect(withThinking.passed).toBe(true);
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

  test("INV-05c: CodeBuddySdkDriver never writes plaintext ctx.apiKey to disk, verifies templates, and captures trajectory artifacts", async () => {
    const outerTmp = join(tmpdir(), `rp-cb-${Date.now()}`);
    mkdirSync(outerTmp, { recursive: true });
    const realSecret = "sk-codebuddy-never-on-disk-99999";
    let observedDiskConfig = "";

    const driver = new CodeBuddySdkDriver(async (pkg) => {
      if (pkg !== "@tencent-ai/codebuddy-code") return null;
      return {
        async *query(opts: { cwd?: string }) {
          if (opts.cwd) {
            observedDiskConfig = readFileSync(
              join(opts.cwd, ".codebuddy/models.json"),
              "utf8",
            );
            // Complete the parallel-tools task properly
            writeFileSync(
              join(opts.cwd, "summary.json"),
              JSON.stringify({ total: 100 }),
              "utf8",
            );
          }
          yield {
            type: "assistant",
            text: "Computed sum 100 and wrote summary.json",
            usage: { input_tokens: 40, output_tokens: 15 },
          };
        },
      };
    });

    try {
      const res = await driver.executeLongTask(
        {
          runId: "run_cb_sec",
          caseId: "case_cb",
          protocol: "openai-chat",
          proxyBaseUrl: "http://127.0.0.1:18080",
          apiKey: realSecret,
          model: "gpt-5",
          sandboxesDir: outerTmp,
          signal: new AbortController().signal,
        },
        {
          template: "parallel-tools",
          steps: 3,
          contextPressureTokens: 0,
          thinkingEnabled: false,
          thinkingEffort: "low",
          thinkingBudgetTokens: 1024,
          stepTimeoutMs: 5000,
        },
      );

      expect(observedDiskConfig).toContain("lc-proxy-managed");
      expect(observedDiskConfig).not.toContain(realSecret);
      expect(res.objectivePassed).toBe(true);
      expect(res.stepsExecuted).toBe(1);
      expect(res.artifact).toBeDefined();
      expect(
        res.artifact?.fileDiffs.some((d) => d.path === "summary.json"),
      ).toBe(true);
    } finally {
      rmSync(outerTmp, { recursive: true, force: true });
    }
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

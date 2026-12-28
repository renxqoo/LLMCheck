import type { LongTaskTemplate } from "@llmcheck/spec";
import { parseJsonObject } from "@llmcheck/protocols";

export const TRUSTED_BUGFIX_TEST_SOURCE = `import { expect, test } from "bun:test";\nimport { discountedTotal } from "./math.ts";\ntest("applies 20% discount", () => {\n  expect(discountedTotal([50, 50], 0.2)).toBe(80);\n});\n`;

export interface SandboxFileAccess {
  readonly dir: string;
  readonly rootReal: string;
  read(relPath: string): Promise<string>;
  write(relPath: string, content: string): Promise<void>;
}

export interface TemplateVerificationResult {
  readonly passed: boolean;
  readonly output: string;
}

export interface VerifyTemplateOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly finalText: string;
  readonly hadThinkingTrace: boolean;
}

export async function seedSandboxTemplate(
  sandbox: SandboxFileAccess,
  template: LongTaskTemplate,
): Promise<void> {
  if (template === "repo-bugfix") {
    await sandbox.write(
      "src/math.ts",
      `export function discountedTotal(prices: number[], discountRate: number): number {\n  // BUG: adds discount instead of subtracting it\n  const sum = prices.reduce((a, b) => a + b, 0);\n  return sum * (1 + discountRate);\n}\n`,
    );
    await sandbox.write("src/math.test.ts", TRUSTED_BUGFIX_TEST_SOURCE);
    return;
  }

  if (template === "parallel-tools") {
    for (let i = 1; i <= 4; i++) {
      await sandbox.write(
        `shard_${i}.json`,
        JSON.stringify({
          shard: i,
          value: i * 10,
          checksum: `CHK_${i * 10}`,
        }),
      );
    }
    return;
  }

  await sandbox.write(
    "state.json",
    JSON.stringify({ step: 0, accumulator: 1, history: [] }, null, 2),
  );
}

export async function verifyRepoBugfix(
  sandbox: SandboxFileAccess,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<TemplateVerificationResult> {
  if (signal?.aborted) {
    return {
      passed: false,
      output: "Sandbox verification aborted before execution",
    };
  }

  // Re-write the canonical test file before executing so an untrusted model
  // cannot cheat by weakening src/math.test.ts.
  await sandbox.write("src/math.test.ts", TRUSTED_BUGFIX_TEST_SOURCE);

  // Strip host secrets (API keys, master key, cloud creds) before executing
  // model-written code inside the sandbox.
  const minimalEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: sandbox.rootReal,
    TMPDIR: sandbox.rootReal,
  };
  if (process.env.BUN_INSTALL) {
    minimalEnv.BUN_INSTALL = process.env.BUN_INSTALL;
  }

  const proc = Bun.spawn(["bun", "test", "src/math.test.ts"], {
    cwd: sandbox.rootReal,
    env: minimalEnv,
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const killProc = () => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killProc();
  }, timeoutMs);
  const onAbort = () => killProc();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      return {
        passed: false,
        output: `Sandbox verification timed out after ${timeoutMs}ms`,
      };
    }
    if (signal?.aborted) {
      return {
        passed: false,
        output: "Sandbox verification aborted",
      };
    }
    return { passed: code === 0, output: `${stdout}\n${stderr}`.trim() };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function verifyParallelTools(
  sandbox: SandboxFileAccess,
): Promise<TemplateVerificationResult> {
  try {
    const raw = await sandbox.read("summary.json");
    const parsed = parseJsonObject(raw);
    if (!parsed) {
      return {
        passed: false,
        output: `summary.json must be a JSON object: ${raw.slice(0, 200)}`,
      };
    }
    const values = Object.values(parsed);
    const has100 =
      parsed.total === 100 ||
      parsed.sum === 100 ||
      parsed.totalValue === 100 ||
      values.includes(100);
    return {
      passed: has100,
      output: has100
        ? `summary.json verified with exact total=100: ${raw.slice(0, 200)}`
        : `summary.json parsed but did not contain expected total=100: ${raw.slice(0, 200)}`,
    };
  } catch (err) {
    return {
      passed: false,
      output: `summary.json missing or invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function verifyDeterministicChain(
  sandbox: SandboxFileAccess,
): Promise<TemplateVerificationResult> {
  try {
    const raw = await sandbox.read("state.json");
    const parsed = parseJsonObject(raw);
    if (!parsed) {
      return {
        passed: false,
        output: `state.json must be a JSON object: ${raw.slice(0, 200)}`,
      };
    }
    const step = typeof parsed.step === "number" ? parsed.step : 0;
    const acc = typeof parsed.accumulator === "number" ? parsed.accumulator : 0;
    const passed = step >= 1 || acc > 1;
    return {
      passed,
      output: passed
        ? `state.json progressed cleanly (step=${step}, accumulator=${acc})`
        : `state.json did not advance beyond initial seed (step=${step}, accumulator=${acc})`,
    };
  } catch (err) {
    return {
      passed: false,
      output: `state.json unreadable or invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function verifyLongOutput(
  finalText: string,
): TemplateVerificationResult {
  const len = finalText.trim().length;
  const passed = len >= 120;
  return {
    passed,
    output: passed
      ? `Long-output generation verified (${len} chars without premature truncation)`
      : `Long-output response too short (${len} chars < 120)`,
  };
}

export function verifyThinkingDebug(
  hadThinkingTrace: boolean,
  finalText: string,
): TemplateVerificationResult {
  const replyLen = finalText.trim().length;
  const passed = hadThinkingTrace && replyLen >= 20;
  return {
    passed,
    output: passed
      ? `Thinking-debug task verified (thinkingTrace=${hadThinkingTrace}, replyLen=${replyLen})`
      : !hadThinkingTrace
        ? `Thinking-debug failed: missing thinking trace (replyLen=${replyLen})`
        : `Thinking-debug failed: diagnosis too short (${replyLen} chars < 20)`,
  };
}

export async function verifySandboxTemplate(
  sandbox: SandboxFileAccess,
  template: LongTaskTemplate,
  opts: VerifyTemplateOptions,
): Promise<TemplateVerificationResult> {
  switch (template) {
    case "inventory-sum":
    case "cursor-chain":
      throw new Error("Cursor chains require a supported agent driver");
    case "repo-bugfix":
      return verifyRepoBugfix(sandbox, opts.signal, opts.timeoutMs);
    case "parallel-tools":
      return verifyParallelTools(sandbox);
    case "deterministic-chain":
      return verifyDeterministicChain(sandbox);
    case "long-output":
      return verifyLongOutput(opts.finalText);
    case "thinking-debug":
      return verifyThinkingDebug(opts.hadThinkingTrace, opts.finalText);
  }
}

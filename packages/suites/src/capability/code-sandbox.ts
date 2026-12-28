import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripMarkdownFence } from "../helpers/json-extract.ts";

const FORBIDDEN_SANDBOX_PATTERNS: ReadonlyArray<{
  re: RegExp;
  reason: string;
}> = [
  {
    re: /(?:^|[\n;])\s*import\b/,
    reason:
      "static and side-effect module imports are forbidden in pure algorithmic sandbox",
  },
  {
    re: /\bexport\s+[\s\S]*?\bfrom\s+["'`][^"'`]+["'`]/,
    reason: "module re-exports are forbidden in pure algorithmic sandbox",
  },
  {
    re: /\b(?:require|import)\s*\(/,
    reason: "dynamic require/import is forbidden in sandbox",
  },
  {
    re: /(?:node:|bun:)/i,
    reason: "runtime protocol specifiers (node:/bun:) are forbidden in sandbox",
  },
  {
    re: /\b(?:Bun|Deno|process|child_process|global|globalThis|self|window|fetch|WebSocket|XMLHttpRequest|Worker|SharedArrayBuffer|Atomics|eval|Function|Reflect|Proxy|constructor|__proto__|prototype)\b/,
    reason:
      "host runtime, network, process, prototype/constructor, or dynamic eval escapes are forbidden in sandbox",
  },
];

export function extractCodeBlock(raw: string): string {
  return stripMarkdownFence(raw);
}

async function readStreamCapped(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  abortSignal?: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  if (abortSignal) {
    if (abortSignal.aborted) {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
      return "";
    }
    abortSignal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      if (remaining > 0) {
        chunks.push(
          value.byteLength > remaining ? value.subarray(0, remaining) : value,
        );
        total += Math.min(remaining, value.byteLength);
      }
    }
  } catch {
    // stream cancelled on timeout
  } finally {
    abortSignal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(out);
}

/**
 * Static policy check rejecting module imports, runtime globals, and prototype/constructor
 * escape attempts before executing LLM-generated algorithmic code in the subprocess sandbox.
 */
export function checkSandboxCodePolicy(code: string): string | null {
  for (const rule of FORBIDDEN_SANDBOX_PATTERNS) {
    if (rule.re.test(code)) {
      return `Sandbox policy violation: ${rule.reason}`;
    }
  }
  return null;
}

/**
 * Isolated subprocess execution of pure algorithmic TypeScript code using `bun test`
 * (default mode; pass `sandboxMode: "static-only"` to opt out of code execution):
 * - Strict lexical guard blocks all static/side-effect/dynamic imports, `global`/`globalThis`,
 *   `constructor`/`__proto__`, `Bun`/`process`/`fetch`/`eval`/`Function` escapes
 * - Scrubbed environment (`HOME=dir`, `TMPDIR=dir`, zero inherited API keys), 64KB capped output,
 *   5s hard timeout with reader cancellation so lingering grandchildren cannot hang cleanup
 * - Requires explicit cryptographic PASS_SENTINEL printed after all assertions succeed
 */
export async function executeCodeInSandbox(params: {
  readonly code: string;
  readonly testSource: string;
  readonly passSentinel: string;
  readonly sandboxesDir?: string;
  readonly timeoutMs?: number;
}): Promise<{
  passed: boolean;
  exitCode: number;
  output: string;
  timedOut: boolean;
}> {
  const violation = checkSandboxCodePolicy(params.code);
  if (violation) {
    return {
      passed: false,
      exitCode: 126,
      output: violation,
      timedOut: false,
    };
  }

  const root = params.sandboxesDir ?? tmpdir();
  const dir = join(root, `llmcheck-sandbox-cap-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const timeoutMs = params.timeoutMs ?? 5000;
  const MAX_OUTPUT_BYTES = 64 * 1024;

  try {
    writeFileSync(join(dir, "solution.ts"), params.code, "utf8");
    writeFileSync(join(dir, "solution.test.ts"), params.testSource, "utf8");

    const proc = Bun.spawn(["bun", "test", "solution.test.ts"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: dir,
        TMPDIR: dir,
        BUN_INSTALL_CACHE_DIR: dir,
        NO_COLOR: "1",
      },
    });

    const timeoutAbort = new AbortController();
    let timedOut = false;
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      const id = setTimeout(() => {
        timedOut = true;
        timeoutAbort.abort();
        try {
          proc.kill(9);
        } catch {
          // ignore race
        }
        resolve("timeout");
      }, timeoutMs);
      proc.exited.finally(() => clearTimeout(id));
    });

    const runPromise = Promise.all([
      readStreamCapped(proc.stdout, MAX_OUTPUT_BYTES, timeoutAbort.signal),
      readStreamCapped(proc.stderr, MAX_OUTPUT_BYTES, timeoutAbort.signal),
      proc.exited,
    ]);

    const raceResult = await Promise.race([runPromise, timeoutPromise]);
    if (raceResult === "timeout") {
      return {
        passed: false,
        exitCode: 124,
        output: `Sandbox execution timed out after ${timeoutMs}ms`,
        timedOut: true,
      };
    }
    const [stdout, stderr, exitCode] = raceResult;
    const combined = `${stdout}\n${stderr}`.trim();
    const sentinelVerified = combined.includes(params.passSentinel);
    return {
      passed: !timedOut && exitCode === 0 && sentinelVerified,
      exitCode: timedOut ? 124 : exitCode,
      output: combined.slice(0, 2000),
      timedOut,
    };
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
}

import { randomBytes } from "node:crypto";
import type { SandboxCheckConfig } from "@llmcheck/spec";
import {
  checkSandboxCodePolicy,
  executeCodeInSandbox,
  extractCodeBlock,
} from "../capability/code-sandbox.ts";

export interface SandboxCheckOutcome {
  readonly passed: boolean;
  readonly exitCode: number;
  readonly output: string;
  readonly timedOut: boolean;
  readonly blockedByPolicy?: boolean;
}

const TS_TRANSPILER = new Bun.Transpiler({ loader: "ts" });

const RESERVED_BINDING_NAMES = new Set([
  "__solution",
  "__exported",
  "__runVerify",
  "solution",
  "assert",
  "assertEqual",
  "expect",
  "test",
  "console",
  "Error",
  "JSON",
  "Math",
  "Object",
  "Array",
  "String",
  "Number",
  "Boolean",
  "Date",
  "RegExp",
  "Map",
  "Set",
  "Promise",
  "Symbol",
  "BigInt",
  "default",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "let",
  "await",
  "async",
]);

/**
 * Runs a user-attached TypeScript verification script against model-generated code
 * in an isolated `bun test` subprocess.
 *
 * Security invariants:
 * - Opt-in by default on server/programmatic deployments (`allowCustomSandbox === true` required).
 * - Both model-generated `code` AND user-supplied `testSource` undergo native TypeScript AST
 *   import/syntax scanning + comment-stripped policy checks.
 * - `testSource` is validated independently as a complete syntactic unit so unbalanced braces
 *   cannot break out of the test callback wrapper.
 */
export async function runSandboxCheck(params: {
  readonly responseText: string;
  readonly config: SandboxCheckConfig;
  readonly sandboxesDir?: string;
  readonly allowCustomSandbox?: boolean;
}): Promise<SandboxCheckOutcome> {
  if (params.allowCustomSandbox !== true) {
    return {
      passed: false,
      exitCode: -1,
      output:
        "Custom sandbox checks are disabled by default. Pass allowCustomSandbox=true or set LLMCHECK_ALLOW_CUSTOM_SANDBOX=1 to explicitly enable.",
      timedOut: false,
      blockedByPolicy: true,
    };
  }

  const testViolation = checkSandboxCodePolicy(params.config.testSource);
  if (testViolation) {
    return {
      passed: false,
      exitCode: -1,
      output: `Verification script rejected — ${testViolation}`,
      timedOut: false,
      blockedByPolicy: true,
    };
  }

  // Ensure testSource is syntactically balanced inside an async block (prevents `});` breakout)
  try {
    const wrappedCheck = `async function __check() {\n${params.config.testSource}\n}`;
    const checkScan = TS_TRANSPILER.scan(wrappedCheck);
    if (checkScan.imports.length > 0 || checkScan.exports.length > 0) {
      return {
        passed: false,
        exitCode: -1,
        output:
          "Verification script rejected — imports and top-level exports are forbidden",
        timedOut: false,
        blockedByPolicy: true,
      };
    }
  } catch (err) {
    return {
      passed: false,
      exitCode: -1,
      output: `Verification script syntax rejected — ${err instanceof Error ? err.message : String(err)}`,
      timedOut: false,
      blockedByPolicy: true,
    };
  }

  const code =
    params.config.extractMode === "raw"
      ? params.responseText
      : extractCodeBlock(params.responseText);

  const codeViolation = checkSandboxCodePolicy(code);
  if (codeViolation) {
    return {
      passed: false,
      exitCode: -1,
      output: `Model solution rejected — ${codeViolation}`,
      timedOut: false,
      blockedByPolicy: true,
    };
  }

  const passSentinel = `PASS_${randomBytes(8).toString("hex")}`;
  const bindings = buildSolutionBindings(code);
  const wrappedTestSource = `
import { test, expect } from "bun:test";
import * as __solutionMod from "./solution.ts";

function assert(cond: unknown, msg = "Assertion failed"): void {
  if (!cond) throw new Error(msg);
}
function assertEqual(actual: unknown, expected: unknown, msg?: string): void {
  try {
    expect(actual).toEqual(expected);
  } catch (err) {
    if (msg) {
      throw new Error(msg + ": " + (err instanceof Error ? err.message : String(err)));
    }
    throw err;
  }
}

async function __runVerify(__solution: Record<string, unknown>): Promise<void> {
  ${bindings}
  ${params.config.testSource}
}

test("custom sandbox verification", async () => {
  await __runVerify(__solutionMod as Record<string, unknown>);
  console.log(${JSON.stringify(passSentinel)});
});
`;

  const result = await executeCodeInSandbox({
    code,
    testSource: wrappedTestSource,
    passSentinel,
    sandboxesDir: params.sandboxesDir,
    timeoutMs: params.config.timeoutMs,
  });

  return {
    passed: result.passed,
    exitCode: result.exitCode,
    output: result.output,
    timedOut: result.timedOut,
  };
}

/**
 * Extracts real exported identifiers using Bun's native TypeScript AST scanner
 * (ignoring comments and string literals) and filters reserved/global names.
 */
function buildSolutionBindings(code: string): string {
  const validIdent = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
  let exportsList: string[];
  try {
    exportsList = TS_TRANSPILER.scan(code).exports;
  } catch {
    exportsList = [];
  }
  const names = exportsList.filter(
    (id) => validIdent.test(id) && !RESERVED_BINDING_NAMES.has(id),
  );
  return names
    .map(
      (id) =>
        `const ${id} = __solution[${JSON.stringify(id)}] as (...args: unknown[]) => unknown;`,
    )
    .join("\n  ");
}

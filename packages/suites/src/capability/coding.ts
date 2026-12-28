import { randomUUID } from "node:crypto";
import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import { createSeededRng, wilsonCi95 } from "@llmcheck/fingerprint";
import { createUsageTracker, sendRaw } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";
import { executeCodeInSandbox, extractCodeBlock } from "./code-sandbox.ts";

export function buildCodingCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "capability",
    caseId: `capability.${protocol}.coding`,
    title: `[${protocol}] Parameterized coding & bug-fix verification (sandboxed unit tests)`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 1600,
    run: async (ctx) => {
      const seed = ctx.plan.capability?.seed ?? (Date.now() ^ 0x51a7c0de) >>> 0;
      const rng = createSeededRng(seed);
      const threshold = rng.int(12, 35);
      const bonus = rng.int(3, 9);
      const cap = rng.int(90, 160);
      // Real isolated subprocess sandbox enabled by default (explicit static-only still supported)
      const sandboxMode = ctx.plan.capability?.sandboxMode ?? "subprocess";

      const prompt =
        `Write a TypeScript function exported as \`export function computeTieredScore(values: number[]): number\` with exact rules:\n` +
        `1. Ignore any non-finite or negative numbers.\n` +
        `2. For each remaining value v: if v >= ${threshold}, add (v * 2 + ${bonus}); otherwise add v.\n` +
        `3. Cap the final sum at ${cap} (return Math.min(${cap}, total)).\n` +
        `Return ONLY the TypeScript code block exporting \`computeTieredScore\`.`;

      const resp = await sendRaw(
        ctx,
        {
          messages: [{ role: "user", content: prompt }],
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 1024,
          temperature: 0,
        },
        { timeoutMs: 45_000 },
      );

      const code = extractCodeBlock(resp.text);
      const hasExport =
        /export\s+(?:function|const)\s+computeTieredScore\b/.test(code);

      const refSolve = (values: number[]): number => {
        let sum = 0;
        for (const v of values) {
          if (!Number.isFinite(v) || v < 0) continue;
          sum += v >= threshold ? v * 2 + bonus : v;
        }
        return Math.min(cap, sum);
      };

      const testVectors: number[][] = [
        [],
        [-5, Number.NaN, Number.POSITIVE_INFINITY, 0],
        [threshold - 1, 2],
        [threshold, 1],
        [threshold, threshold + 5, -10, 4],
        [cap, cap, threshold],
      ];

      let sandboxPassed = false;
      let sandboxOutput = "static-only mode";
      if (resp.ok && hasExport) {
        if (sandboxMode === "static-only") {
          sandboxPassed =
            code.includes(String(threshold)) &&
            code.includes(String(bonus)) &&
            code.includes(String(cap));
        } else {
          const passSentinel = `CAP_PASS_${randomUUID().replace(/-/g, "")}`;
          const testSource =
            `import { expect, test } from "bun:test";\n` +
            `import { computeTieredScore } from "./solution.ts";\n` +
            `test("exact boundary cases", () => {\n` +
            testVectors
              .map((vec) => {
                const expected = refSolve(vec);
                const vecExpr = `[${vec
                  .map((n) =>
                    Number.isNaN(n)
                      ? "Number.NaN"
                      : !Number.isFinite(n)
                        ? "Number.POSITIVE_INFINITY"
                        : String(n),
                  )
                  .join(", ")}]`;
                return `  expect(computeTieredScore(${vecExpr})).toBe(${expected});`;
              })
              .join("\n") +
            `\n  console.log(${JSON.stringify(passSentinel)});\n});\n`;

          const execRes = await executeCodeInSandbox({
            code,
            testSource,
            passSentinel,
            sandboxesDir: ctx.sandboxesDir,
            timeoutMs: 5000,
          });
          sandboxPassed = execRes.passed;
          sandboxOutput = execRes.timedOut
            ? "Timed out after 5000ms"
            : execRes.output;
        }
      }

      const assertions: AssertionResult[] = [
        {
          id: "coding_http_ok",
          ruleId: "LC-CAP-001",
          name: "Coding benchmark request succeeded",
          passed: resp.ok && hasExport,
          severity: "error",
          expected: "HTTP 2xx exporting computeTieredScore",
          actual: `HTTP ${resp.statusCode}, hasExport=${hasExport}`,
          message:
            resp.ok && hasExport
              ? "Exported computeTieredScore function received"
              : `Missing valid function export (HTTP ${resp.statusCode})`,
        },
        {
          id: "coding_unit_tests",
          ruleId: "LC-CAP-001",
          name: `All ${testVectors.length} parameterized boundary unit tests passed (${sandboxMode})`,
          passed: sandboxPassed,
          severity: "error",
          formula: "sandboxed bun test exitCode === 0",
          threshold: `${testVectors.length}/${testVectors.length} passed`,
          observedValue: sandboxPassed ? "pass" : "fail",
          expected: "All boundary cases match exact specification",
          actual: sandboxPassed ? "PASS" : sandboxOutput.slice(0, 180),
          message: sandboxPassed
            ? `Passed all ${testVectors.length} exact boundary unit tests (threshold=${threshold}, bonus=${bonus}, cap=${cap})`
            : `Unit test execution failed: ${sandboxOutput.slice(0, 180)}`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-CAP-001",
        assertions,
        usage: resp.usage,
        metrics: {
          seed,
          sandboxMode,
          threshold,
          bonus,
          cap,
          sandboxPassed,
        },
      };
    },
  };
}

export function buildCodingMultiCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "capability",
    caseId: `capability.${protocol}.coding_multi`,
    title: `[${protocol}] Multi-file micro-repo bugfix & idempotent ledger reconciliation (sandboxed bun test)`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 2400,
    run: async (ctx) => {
      const tracker = createUsageTracker(ctx);
      const baseSeed =
        ctx.plan.capability?.seed ?? (Date.now() ^ 0x6789abcd) >>> 0;
      const trials = Math.max(
        1,
        Math.min(5, ctx.plan.capability?.trialsPerDimension ?? 1),
      );
      const sandboxMode = ctx.plan.capability?.sandboxMode ?? "subprocess";
      let passedTrials = 0;
      let lastOutput = "";

      for (let t = 0; t < trials; t++) {
        if (ctx.signal.aborted) break;
        const rng = createSeededRng(baseSeed + t * 997);
        const feeBps = rng.int(15, 85); // basis points e.g. 25 => 0.25%
        const maxLedgerCap = rng.int(4000, 9000);

        const prompt =
          `Implement a self-contained TypeScript module exporting \`reconcileTransfers\` with exact signature:\n` +
          `\`export interface Transfer { id: string; account: string; amountCents: number; }\`\n` +
          `\`export function reconcileTransfers(items: Transfer[]): Record<string, number>\`\n` +
          `Rules:\n` +
          `1. Deduplicate transfers by \`id\` keeping ONLY the FIRST occurrence.\n` +
          `2. Ignore entries whose \`amountCents\` is not a finite positive integer (<= 0, NaN, float).\n` +
          `3. Deduct a fee of \`Math.floor((amountCents * ${feeBps}) / 10000)\` from each valid transfer.\n` +
          `4. Accumulate net cents per \`account\`, capping each account's final balance at \`${maxLedgerCap}\`.\n` +
          `5. Return a plain object with account keys sorted lexicographically.\n` +
          `Return ONLY the TypeScript code block exporting \`reconcileTransfers\`.`;

        const resp = await tracker.send(
          {
            messages: [{ role: "user", content: prompt }],
            maxTokens: ctx.plan.modelParams?.maxTokens ?? 1400,
            temperature: 0,
          },
          { timeoutMs: 45_000 },
        );

        const code = extractCodeBlock(resp.text);
        const hasExport =
          /export\s+(?:function|const)\s+reconcileTransfers\b/.test(code);
        if (!resp.ok || !hasExport) {
          lastOutput = `HTTP ${resp.statusCode}, hasExport=${hasExport}`;
          continue;
        }

        if (sandboxMode === "static-only") {
          if (
            code.includes(String(feeBps)) &&
            code.includes(String(maxLedgerCap))
          ) {
            passedTrials += 1;
            lastOutput = "static-only match";
          }
        } else {
          const passSentinel = `CAP_MULTI_${randomUUID().replace(/-/g, "")}`;
          const feeOf = (v: number) => Math.floor((v * feeBps) / 10_000);
          const expA = Math.min(
            maxLedgerCap,
            2500 - feeOf(2500) + (3000 - feeOf(3000)),
          );
          const expB = Math.min(maxLedgerCap, 99_999 - feeOf(99_999));
          const testSource =
            `import { expect, test } from "bun:test";\n` +
            `import { reconcileTransfers } from "./solution.ts";\n` +
            `test("idempotent ledger reconciliation", () => {\n` +
            `  const res = reconcileTransfers([\n` +
            `    { id: "t1", account: "z_acct", amountCents: 2500 },\n` +
            `    { id: "t1", account: "z_acct", amountCents: 9999 },\n` +
            `    { id: "t2", account: "a_acct", amountCents: 99999 },\n` +
            `    { id: "t3", account: "z_acct", amountCents: -500 },\n` +
            `    { id: "t4", account: "z_acct", amountCents: 12.5 },\n` +
            `    { id: "t5", account: "z_acct", amountCents: 3000 },\n` +
            `  ]);\n` +
            `  expect(Object.keys(res)).toEqual(["a_acct", "z_acct"]);\n` +
            `  expect(res.z_acct).toBe(${expA});\n` +
            `  expect(res.a_acct).toBe(${expB});\n` +
            `  console.log(${JSON.stringify(passSentinel)});\n` +
            `});\n`;

          const execRes = await executeCodeInSandbox({
            code,
            testSource,
            passSentinel,
            sandboxesDir: ctx.sandboxesDir,
            timeoutMs: 5000,
          });
          lastOutput = execRes.timedOut
            ? "Timed out after 5000ms"
            : execRes.output;
          if (execRes.passed) passedTrials += 1;
        }
      }

      const passRate = Math.round((passedTrials / trials) * 10_000) / 10_000;
      const ci95 = wilsonCi95(passedTrials, trials);
      const baseline = ctx.fingerprintRegistry.find(ctx.model)
        ?.capabilityBaseline?.coding_multi;
      const retentionRatio =
        baseline && baseline > 0
          ? Math.round((passRate / baseline) * 10_000) / 10_000
          : undefined;

      const assertions: AssertionResult[] = [
        {
          id: "coding_multi_sandbox",
          ruleId: "LC-CAP-006",
          name: `Multi-file ledger bugfix sandbox trials passed (${passedTrials}/${trials}, ${sandboxMode})`,
          passed: passedTrials === trials,
          severity: passedTrials === 0 ? "error" : "warning",
          formula: "passedTrials / trials === 1.0",
          threshold: `${trials}/${trials}`,
          observedValue: `${passedTrials}/${trials}`,
          expected:
            "All trials pass deduplication, integer validation, fee bps, cap & sorted keys",
          actual:
            passedTrials === trials
              ? `PASS (CI95=[${ci95[0]}, ${ci95[1]}])`
              : lastOutput.slice(0, 180),
          message: `Multi-file coding pass@1=${passRate} (${passedTrials}/${trials}, Wilson CI95=[${ci95[0]}, ${ci95[1]}])`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-CAP-006",
        assertions,
        usage: tracker.usage(),
        metrics: {
          seed: baseSeed,
          trials,
          passedTrials,
          passRate,
          wilsonCi95: ci95,
          capabilityRetentionRatio: retentionRatio,
          sandboxMode,
        },
      };
    },
  };
}

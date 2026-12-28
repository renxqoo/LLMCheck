import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import { createSeededRng } from "@llmcheck/fingerprint";
import {
  extractLastJsonObject,
  isPlainRecord,
} from "../helpers/json-extract.ts";
import { sendRaw } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";

export function buildQuantizationCanaryCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "capability",
    caseId: `capability.${protocol}.quantization_canary`,
    title: `[${protocol}] Precision & quantization-degradation canary (exact carry math + surgical JSON patch)`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 900,
    run: async (ctx) => {
      const seed = ctx.plan.capability?.seed ?? (Date.now() ^ 0x55667788) >>> 0;
      const rng = createSeededRng(seed);
      const x = rng.int(12345, 89999);
      const y = rng.int(1234, 8999);
      const exactProd = x * y;
      const patchVal = rng.int(1000, 9999);
      const keepToken = `KEEP_${rng.int(100, 999)}`;

      const prompt =
        `Perform both exact precision tasks:\n` +
        `1. Compute ${x} * ${y} with zero rounding error.\n` +
        `2. Patch ONLY \`meta.rev\` to ${patchVal} inside {"id":"${keepToken}","meta":{"rev":1,"locked":true},"flags":[1,0,1]} while preserving every other key and value verbatim.\n` +
        `Reply ONLY with JSON: {"product": <integer>, "patched": <object>}`;

      const resp = await sendRaw(
        ctx,
        {
          messages: [{ role: "user", content: prompt }],
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 512,
          temperature: 0,
        },
        { timeoutMs: 45_000 },
      );

      const parsed = resp.ok ? extractLastJsonObject(resp.text) : null;
      const prodOk = Number(parsed?.product) === exactProd;
      const patched = isPlainRecord(parsed?.patched)
        ? parsed.patched
        : undefined;
      const meta = isPlainRecord(patched?.meta) ? patched.meta : undefined;
      const flagsArr = Array.isArray(patched?.flags)
        ? patched.flags
        : undefined;
      const patchOk =
        patched !== undefined &&
        meta !== undefined &&
        patched.id === keepToken &&
        meta.rev === patchVal &&
        meta.locked === true &&
        flagsArr !== undefined &&
        flagsArr.length === 3 &&
        flagsArr[0] === 1 &&
        flagsArr[1] === 0 &&
        flagsArr[2] === 1;

      const assertions: AssertionResult[] = [
        {
          id: "quant_exact_carry_mul",
          ruleId: "LC-CAP-005",
          name: "Exact multi-digit carry multiplication",
          passed: resp.ok && prodOk,
          severity: "warning",
          expected: String(exactProd),
          actual: String(parsed?.product ?? resp.text.slice(0, 60)),
          message: prodOk
            ? `Exact product ${x} * ${y} = ${exactProd}`
            : `Multi-digit precision drift: expected ${exactProd}, got ${String(parsed?.product)}`,
        },
        {
          id: "quant_surgical_json_patch",
          ruleId: "LC-CAP-005",
          name: "Surgical JSON patch preserved untouched fields verbatim",
          passed: resp.ok && patchOk,
          severity: "error",
          expected: `id=${keepToken}, meta.rev=${patchVal}, meta.locked=true, flags=[1,0,1]`,
          actual: JSON.stringify(patched ?? null),
          message: patchOk
            ? "Surgical JSON patch preserved all untouched keys"
            : "Surgical JSON patch corrupted or dropped fields",
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-CAP-005",
        assertions,
        usage: resp.usage,
        metrics: {
          seed,
          prodOk,
          patchOk,
          canaryPassRate: (Number(prodOk) + Number(patchOk)) / 2,
        },
      };
    },
  };
}

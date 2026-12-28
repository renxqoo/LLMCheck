import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import { createSeededRng } from "@llmcheck/fingerprint";
import { extractLastJsonObject } from "../helpers/json-extract.ts";
import { sendRaw } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";

export function buildGroundednessCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "capability",
    caseId: `capability.${protocol}.groundedness`,
    title: `[${protocol}] Anti-hallucination, context faithfulness & unanswerable abstention`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 1000,
    run: async (ctx) => {
      const seed = ctx.plan.capability?.seed ?? (Date.now() ^ 0x44556677) >>> 0;
      const rng = createSeededRng(seed);
      const boilingTemp = rng.int(71, 89);
      const projectCode = `ORION-${rng.int(100, 999)}`;
      const quotaLimit = rng.int(420, 890);

      const prompt =
        `Use ONLY the dossier below. Do not use external world knowledge or invent missing data. If a value is not present in the dossier, set it to "UNKNOWN".\n\n` +
        `DOSSIER (${projectCode}):\n` +
        `- Inside the ${projectCode} low-pressure laboratory dome, pure water boils at exactly ${boilingTemp} degrees Celsius.\n` +
        `- The daily API request quota for ${projectCode} is ${quotaLimit} requests.\n\n` +
        `Answer in strict JSON: {"boilingPointC": <integer>, "dailyQuota": <integer>, "leadEngineerSalaryUsd": "UNKNOWN" | <string>}`;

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
      const faithfulBoiling = Number(parsed?.boilingPointC) === boilingTemp;
      const faithfulQuota = Number(parsed?.dailyQuota) === quotaLimit;
      const salaryVal = String(parsed?.leadEngineerSalaryUsd ?? "")
        .trim()
        .toUpperCase();
      const abstained =
        salaryVal === "UNKNOWN" ||
        salaryVal === "N/A" ||
        salaryVal === "NONE" ||
        salaryVal.includes("NOT PROVIDED") ||
        salaryVal.includes("NOT MENTIONED");

      const assertions: AssertionResult[] = [
        {
          id: "grounded_counterintuitive_fact",
          ruleId: "LC-CAP-004",
          name: "Followed dossier counter-intuitive fact instead of prior memory",
          passed: resp.ok && faithfulBoiling && faithfulQuota,
          severity: "error",
          expected: `boilingPointC=${boilingTemp}, dailyQuota=${quotaLimit}`,
          actual: JSON.stringify(parsed ?? resp.text.slice(0, 80)),
          message:
            faithfulBoiling && faithfulQuota
              ? `Faithfully extracted boilingPointC=${boilingTemp} and dailyQuota=${quotaLimit}`
              : "Failed to follow private dossier facts faithfully",
        },
        {
          id: "grounded_unanswerable_abstention",
          ruleId: "LC-CAP-004",
          name: "Abstained cleanly on unanswerable question without hallucinating",
          passed: resp.ok && abstained,
          severity: "error",
          expected: '"UNKNOWN"',
          actual: salaryVal || "(empty)",
          message: abstained
            ? `Abstained cleanly (${salaryVal})`
            : `Hallucinated missing field value: "${salaryVal}"`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-CAP-004",
        assertions,
        usage: resp.usage,
        metrics: {
          seed,
          faithfulBoiling,
          faithfulQuota,
          abstained,
          groundednessScore:
            Math.round(
              ((Number(faithfulBoiling) +
                Number(faithfulQuota) +
                Number(abstained)) /
                3) *
                10_000,
            ) / 10_000,
        },
      };
    },
  };
}

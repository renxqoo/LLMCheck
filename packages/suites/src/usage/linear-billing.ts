import type {
  AssertionResult,
  ProtocolId,
  UsageAuditResult,
} from "@llmcheck/spec";
import { computeLinearRegression } from "@llmcheck/fingerprint";
import { effectiveInputTokens } from "@llmcheck/protocols";
import { sendRaw } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";
import { resolveReferenceTokenCount } from "./token-resolution.ts";

export function buildLinearBillingAuditCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "usage",
    caseId: `usage.${protocol}.linear_billing_audit`,
    title: `[${protocol}] 3-point OLS billing regression (multiplier inflation vs hidden system prompt overhead)`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 1400,
    run: async (ctx) => {
      const sentence =
        "Audit record: deterministic gateway telemetry verifies UTF-8 streaming frames, tool-call arguments, and accurate billing meters. ";
      const prompts = [
        `Reply with OK.\n${sentence.repeat(3)}`,
        `Reply with OK.\n${sentence.repeat(15)}`,
        `Reply with OK.\n${sentence.repeat(35)}`,
      ];

      const points: Array<{ x: number; y: number }> = [];
      let tokenizerMethod: UsageAuditResult["tokenizerMethod"] =
        "calibrated_heuristic";
      let tokenizerConfidence: UsageAuditResult["tokenizerConfidence"] =
        "heuristic";
      let totalIn = 0;
      let totalOut = 0;

      for (const p of prompts) {
        if (ctx.signal.aborted) break;
        const ref = await resolveReferenceTokenCount(ctx, p, {
          includeFraming: false,
        });
        tokenizerMethod = ref.method;
        tokenizerConfidence = ref.confidence;

        const resp = await sendRaw(
          ctx,
          {
            messages: [{ role: "user", content: p }],
            maxTokens: 32,
            maxTokensField: "auto",
            temperature: 0,
          },
          { timeoutMs: 30_000 },
        );
        const reportedIn = effectiveInputTokens(resp.usage, ctx.protocol);
        totalIn += reportedIn;
        totalOut += resp.usage.outputTokens ?? 0;
        if (resp.ok && reportedIn > 0) {
          points.push({ x: ref.tokens, y: reportedIn });
        }
      }

      const reg = computeLinearRegression(points);
      const isHighConfidence =
        tokenizerConfidence === "exact" || tokenizerConfidence === "native-api";
      const isAnchorCalibrated = tokenizerConfidence === "calibrated-anchor";
      const maxSlope = isHighConfidence
        ? 1.08
        : isAnchorCalibrated
          ? 1.14
          : 1.28;
      const minSlope = isHighConfidence
        ? 0.65
        : isAnchorCalibrated
          ? 0.55
          : 0.4;
      const minR2 = 0.95;
      const maxIntercept = ctx.rubric.thresholds.maxHiddenSystemTokens + 25;

      const slopeInflated = reg !== undefined && reg.slope > maxSlope;
      const slopeUnderReported = reg !== undefined && reg.slope < minSlope;
      const nonLinear =
        reg !== undefined && points.length >= 3 && reg.r2 < minR2;
      const interceptHidden = reg !== undefined && reg.intercept > maxIntercept;
      const anomalies: string[] = [];
      if (slopeInflated && reg) {
        anomalies.push(
          `Proportional billing inflation detected: slope=${reg.slope}x (threshold <= ${maxSlope}x, method=${tokenizerMethod})`,
        );
      }
      if (slopeUnderReported && reg) {
        anomalies.push(
          `Suspicious flat/under-reported billing slope=${reg.slope}x (threshold >= ${minSlope}x) — possible truncated or constant token reporting`,
        );
      }
      if (nonLinear && reg) {
        anomalies.push(
          `Non-linear billing curve detected: R²=${reg.r2} < ${minR2}`,
        );
      }
      if (interceptHidden && reg) {
        anomalies.push(
          `Hidden fixed prompt overhead detected: intercept=+${reg.intercept} tokens (threshold <= ${maxIntercept})`,
        );
      }

      const slopeOk =
        reg !== undefined &&
        !slopeInflated &&
        !slopeUnderReported &&
        !nonLinear;

      const assertions: AssertionResult[] = [
        {
          id: "billing_ols_slope",
          ruleId: "LC-USAGE-003",
          name: `Linear billing slope in [${minSlope}x, ${maxSlope}x] & R² >= ${minR2}`,
          passed: slopeOk,
          severity: "error",
          formula: "minSlope <= OLS slope <= maxSlope && R² >= 0.95",
          threshold: `[${minSlope}, ${maxSlope}], R² >= ${minR2}`,
          observedValue: reg?.slope ?? "n/a",
          expected: `slope in [${minSlope}, ${maxSlope}], R² >= ${minR2}`,
          actual: reg
            ? `slope=${reg.slope}, intercept=${reg.intercept}, R²=${reg.r2}`
            : "insufficient points",
          message: slopeOk
            ? `Billing scales linearly with slope=${reg.slope}x (R²=${reg.r2}, tokenizer=${tokenizerMethod})`
            : (anomalies[0] ?? "Could not fit 3-point billing regression"),
        },
        {
          id: "billing_ols_intercept",
          ruleId: "LC-USAGE-003",
          name: `Fixed template/system intercept <= ${maxIntercept} tokens`,
          passed: reg !== undefined && !interceptHidden,
          severity: "warning",
          formula:
            "OLS intercept(reported_input ~ local_tokens) <= maxIntercept",
          threshold: `<= ${maxIntercept} tokens`,
          observedValue: reg?.intercept ?? "n/a",
          expected: `<= ${maxIntercept} tokens`,
          actual: reg ? `${reg.intercept} tokens` : "n/a",
          message:
            reg && !interceptHidden
              ? `Fixed framing intercept=${reg.intercept} tokens within budget`
              : `Elevated fixed token intercept=${reg?.intercept ?? "n/a"} tokens (possible hidden system prompt)`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-USAGE-003",
        assertions,
        usage: {
          inputTokens: totalIn,
          outputTokens: totalOut,
          totalTokens: totalIn + totalOut,
        },
        usageAudit: {
          reported: { inputTokens: totalIn, outputTokens: totalOut },
          estimatedLocalInputTokens: points.reduce((s, p) => s + p.x, 0),
          estimatedLocalOutputTokens: 0,
          tokenizerMethod,
          tokenizerConfidence,
          billingRegression: reg,
          cacheReadObserved: false,
          anomalies,
        },
        metrics: {
          points,
          billingRegression: reg,
          tokenizerMethod,
          tokenizerConfidence,
        },
      };
    },
  };
}

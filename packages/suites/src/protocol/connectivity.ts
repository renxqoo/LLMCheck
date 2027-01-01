import type { AssertionResult, DriverId, ProtocolId } from "@llmcheck/spec";
import { describeRefusal } from "../helpers/assertions.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";

export function buildBasicConnectivityCase(params: {
  protocol: ProtocolId;
  driver: DriverId;
  model: string;
}): SuiteCaseDefinition {
  const { protocol, driver, model } = params;
  return {
    suiteId: "protocol",
    caseId: `protocol.${protocol}.basic`,
    title: `[${protocol}] Non-stream connectivity & schema`,
    protocol,
    driver,
    model,
    estimatedTokens: 120,
    run: async (ctx) => {
      const execDriver = ctx.driverRegistry.get(ctx.driverId);
      const resp = await execDriver.executePrompt(
        {
          runId: ctx.runId,
          caseId: ctx.caseId,
          protocol: ctx.protocol,
          proxyBaseUrl: ctx.proxyBaseUrl,
          apiKey: ctx.apiKey,
          authScheme: ctx.authScheme,
          model: ctx.model,
          signal: ctx.signal,
        },
        {
          protocol: ctx.protocol,
          model: ctx.model,
          authScheme: ctx.authScheme,
          messages: [
            { role: "user", content: "Reply with exactly the word: PONG" },
          ],
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 256,
          maxTokensField: ctx.plan.modelParams?.maxTokensField,
          temperature: ctx.plan.modelParams?.temperature,
          topP: ctx.plan.modelParams?.topP,
          seed: ctx.plan.modelParams?.seed,
          stop: ctx.plan.modelParams?.stop,
          frequencyPenalty: ctx.plan.modelParams?.frequencyPenalty,
          presencePenalty: ctx.plan.modelParams?.presencePenalty,
          parallelToolCalls: ctx.plan.modelParams?.parallelToolCalls,
          logprobs: ctx.plan.modelParams?.logprobs,
          topLogprobs: ctx.plan.modelParams?.topLogprobs,
          serviceTier: ctx.plan.modelParams?.serviceTier,
          extraBody: ctx.plan.modelParams?.extraBody,
          stream: false,
          ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
        },
      );

      const refusal = describeRefusal(resp);
      const assertions: AssertionResult[] = [
        {
          id: "http_ok",
          name: "HTTP 2xx without wrapped error",
          passed: resp.ok && resp.statusCode >= 200 && resp.statusCode < 300,
          severity: "critical",
          expected: "2xx valid response",
          actual: `HTTP ${resp.statusCode}${resp.errorBody ? " (wrapped error)" : ""}`,
          message: resp.ok
            ? `Returned HTTP ${resp.statusCode}`
            : `Failed with HTTP ${resp.statusCode}: ${String(resp.rawBodyText).slice(0, 140)}`,
        },
        {
          id: "non_empty_text",
          name: "Non-empty model answer",
          passed: !refusal && resp.text.trim().length > 0,
          severity: "critical",
          expected: "non-empty text containing PONG",
          actual:
            resp.refusal?.slice(0, 80) ??
            refusal ??
            (resp.text.trim().slice(0, 80) || "<empty>"),
          message:
            refusal ??
            (resp.text.trim().length > 0
              ? `Model output "${resp.text.trim().slice(0, 40)}"`
              : "HTTP 200 returned empty assistant content"),
        },
        {
          id: "usage_present",
          name: "Usage token accounting present",
          passed:
            resp.usage.inputTokens !== undefined &&
            resp.usage.outputTokens !== undefined,
          severity: "warning",
          expected: "inputTokens and outputTokens numbers",
          actual: JSON.stringify(resp.usage),
          message:
            resp.usage.inputTokens !== undefined
              ? `Reported in=${resp.usage.inputTokens}, out=${resp.usage.outputTokens}`
              : "Response omitted standard usage token counts",
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-PROTO-001",
        assertions,
        ttftMs: resp.ok ? resp.ttftMs : undefined,
        tps: undefined,
        usage: resp.usage,
        waterfall: resp.waterfall,
        diagnostics: resp.diagnostic ? [resp.diagnostic] : [],
        metrics: {
          echoedModel: resp.echoedModel,
          responseId: resp.responseId,
          finishReason: resp.finishReason,
        },
      };
    },
  };
}

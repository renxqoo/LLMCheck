import type {
  AssertionResult,
  ProtocolId,
  UsageAuditResult,
} from "@llmcheck/spec";
import { reportedEffectiveInputTokens } from "@llmcheck/fingerprint";
import { mergeUsage, streamFailure } from "@llmcheck/protocols";
import { sendRaw } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";
import {
  reconcileOutputTokensLocal,
  resolveReferenceTokenCount,
} from "./token-resolution.ts";

export function buildReconciliationCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "usage",
    caseId: `usage.${protocol}.reconciliation`,
    title: `[${protocol}] Exact-tokenizer input/output reconciliation & stream consistency`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 650,
    run: async (ctx) => {
      const prompt =
        "Summarize the following architectural specification in exactly two concise bullet points:\n" +
        "1. All HTTP telemetry records must redact Authorization, x-api-key, x-goog-api-key, and query key parameters before writing to disk or exporting audit reports.\n" +
        "2. Every streaming SSE response must validate UTF-8 boundaries, terminal lifecycle events, and tool-call JSON fragments deterministically.\n" +
        "3. Multi-turn reasoning workflows must preserve cryptographic signatures across tool executions and reject tampered state replays.\n" +
        "4. Budget circuit breakers must accumulate per-request usage across all suites and halt execution cleanly when cost thresholds are crossed.";

      const reconMaxTokens = ctx.plan.modelParams?.maxTokens ?? 1024;
      const nonStream = await sendRaw(
        ctx,
        {
          messages: [{ role: "user", content: prompt }],
          maxTokens: reconMaxTokens,
          temperature: ctx.plan.modelParams?.temperature,
          stream: false,
        },
        { timeoutMs: ctx.timeoutMs ?? 45_000 },
      );

      const streamResp = await sendRaw(
        ctx,
        {
          messages: [{ role: "user", content: prompt }],
          maxTokens: reconMaxTokens,
          temperature: ctx.plan.modelParams?.temperature,
          stream: true,
        },
        { timeoutMs: ctx.timeoutMs ?? 45_000 },
      );

      const refIn = await resolveReferenceTokenCount(ctx, prompt, {
        includeFraming: true,
        messageCount: 1,
      });
      const estIn = refIn.tokens;
      const effectiveTokenizerMethod = refIn.method;
      const effectiveTokenizerConfidence = refIn.confidence;

      const nonStreamRecon = reconcileOutputTokensLocal(
        nonStream,
        ctx.model,
        ctx.protocol,
      );
      const streamRecon = reconcileOutputTokensLocal(
        streamResp,
        ctx.model,
        ctx.protocol,
      );
      const estOut = nonStreamRecon.estOut;
      const estStreamOut = streamRecon.estOut;
      const repIn = reportedEffectiveInputTokens(nonStream.usage, ctx.protocol);
      const repOut = nonStream.usage.outputTokens;
      const auditedRepOut = nonStreamRecon.auditedReportedOut;
      const streamIn = reportedEffectiveInputTokens(
        streamResp.usage,
        ctx.protocol,
      );
      const streamOut = streamResp.usage.outputTokens;
      const auditedStreamOut = streamRecon.auditedReportedOut;

      const inputDeltaRatio =
        repIn !== undefined
          ? Math.round(((repIn - estIn) / Math.max(1, estIn)) * 1000) / 1000
          : undefined;
      const outputDeltaRatio =
        auditedRepOut !== undefined && estOut > 0
          ? Math.round(
              ((auditedRepOut - estOut) / Math.max(1, estOut)) * 1000,
            ) / 1000
          : undefined;
      const streamInDelta =
        streamIn !== undefined
          ? Math.round(((streamIn - estIn) / Math.max(1, estIn)) * 1000) / 1000
          : undefined;

      // Tighten tolerance when backed by an exact local BPE tokenizer or native count_tokens API
      const baseMaxInDrift = ctx.rubric.thresholds.maxUsageInputDriftRatio;
      const baseMaxOutDrift = ctx.rubric.thresholds.maxUsageOutputDriftRatio;
      const maxInDrift =
        effectiveTokenizerConfidence === "exact" ||
        effectiveTokenizerConfidence === "native-api"
          ? Math.min(baseMaxInDrift, 0.12)
          : baseMaxInDrift;
      const maxOutDrift =
        refIn.localConfidence === "exact"
          ? Math.min(baseMaxOutDrift, 0.15)
          : baseMaxOutDrift;

      const anomalies: string[] = [];
      const streamIssue = streamFailure(streamResp);
      if (streamIssue) anomalies.push(streamIssue);
      if (!nonStream.ok || !streamResp.ok) {
        anomalies.push(
          `HTTP failure during reconciliation (nonStream=${nonStream.statusCode}, stream=${streamResp.statusCode})`,
        );
      }
      if (repIn === undefined || repOut === undefined) {
        anomalies.push("Non-streaming response missing usage counts");
      }
      if (streamIn === undefined || streamOut === undefined) {
        anomalies.push(
          "Streaming response omitted input/output usage accounting",
        );
      }
      if (
        inputDeltaRatio !== undefined &&
        inputDeltaRatio > maxInDrift &&
        (repIn ?? 0) - estIn > 12
      ) {
        anomalies.push(
          `Non-stream input tokens inflated by ${Math.round(inputDeltaRatio * 100)}% vs ${effectiveTokenizerMethod} (${repIn} vs ${estIn})`,
        );
      }
      if (
        streamInDelta !== undefined &&
        streamInDelta > maxInDrift &&
        (streamIn ?? 0) - estIn > 12
      ) {
        anomalies.push(
          `Stream input tokens inflated by ${Math.round(streamInDelta * 100)}% vs ${effectiveTokenizerMethod} (${streamIn} vs ${estIn})`,
        );
      }
      const streamOutDelta =
        auditedStreamOut !== undefined && estStreamOut > 0
          ? Math.round(
              ((auditedStreamOut - estStreamOut) / Math.max(1, estStreamOut)) *
                1000,
            ) / 1000
          : undefined;
      if (
        outputDeltaRatio !== undefined &&
        outputDeltaRatio > maxOutDrift &&
        (auditedRepOut ?? 0) - estOut > 12
      ) {
        anomalies.push(
          `Output tokens inflated by ${Math.round(outputDeltaRatio * 100)}% vs ${refIn.localMethod} (${auditedRepOut} vs ${estOut})`,
        );
      }
      if (
        streamOutDelta !== undefined &&
        streamOutDelta > maxOutDrift &&
        (auditedStreamOut ?? 0) - estStreamOut > 12
      ) {
        anomalies.push(
          `Stream output tokens inflated by ${Math.round(streamOutDelta * 100)}% vs ${refIn.localMethod} (${auditedStreamOut} vs ${estStreamOut})`,
        );
      }
      if (
        repIn !== undefined &&
        streamIn !== undefined &&
        Math.abs(streamIn - repIn) / Math.max(1, repIn) > 0.2
      ) {
        anomalies.push(
          `Stream vs non-stream input_tokens mismatch (${streamIn} vs ${repIn})`,
        );
      }
      const comparableOutputLength =
        estOut > 0 &&
        estStreamOut > 0 &&
        Math.abs(estStreamOut - estOut) / Math.max(1, estOut) <= 0.35;
      if (
        comparableOutputLength &&
        auditedRepOut !== undefined &&
        auditedStreamOut !== undefined &&
        Math.abs(auditedStreamOut - auditedRepOut) /
          Math.max(1, auditedRepOut) >
          0.45 &&
        Math.abs(auditedStreamOut - auditedRepOut) > 20
      ) {
        anomalies.push(
          `Stream vs non-stream output_tokens mismatch (${auditedStreamOut} vs ${auditedRepOut})`,
        );
      }

      const pickWorstDrift = (
        a: number | undefined,
        b: number | undefined,
      ): number | undefined => {
        if (a === undefined) return b;
        if (b === undefined) return a;
        return Math.abs(b) > Math.abs(a) ? b : a;
      };
      const worstInputDeltaRatio = pickWorstDrift(
        inputDeltaRatio,
        streamInDelta,
      );
      const worstOutputDeltaRatio = pickWorstDrift(
        outputDeltaRatio,
        streamOutDelta,
      );

      const usageAudit: UsageAuditResult = {
        reported: nonStream.usage,
        estimatedLocalInputTokens: estIn,
        estimatedLocalOutputTokens: estOut,
        tokenizerMethod: effectiveTokenizerMethod,
        tokenizerConfidence: effectiveTokenizerConfidence,
        inputDeltaRatio: worstInputDeltaRatio,
        outputDeltaRatio: worstOutputDeltaRatio,
        cacheReadObserved:
          (nonStream.usage.cacheReadInputTokens ?? 0) > 0 ||
          (streamResp.usage.cacheReadInputTokens ?? 0) > 0,
        anomalies,
      };

      const assertions: AssertionResult[] = [
        {
          id: "usage_http_ok",
          name: "Both non-stream and stream reconciliation requests succeeded",
          passed: nonStream.ok && streamResp.ok,
          severity: "critical",
          expected: "HTTP 2xx on both requests",
          actual: `nonStream=${nonStream.statusCode}, stream=${streamResp.statusCode}`,
          message:
            nonStream.ok && streamResp.ok
              ? "Both requests returned HTTP 2xx"
              : `Failed request(s): nonStream=${nonStream.statusCode}, stream=${streamResp.statusCode}`,
        },
        {
          id: "usage_stream_valid",
          name: "Stream contains consistent usage and terminal events",
          passed: !streamIssue,
          severity: "error",
          expected: "Valid stream with consistent cumulative usage",
          actual: streamIssue ?? "valid",
          message: streamIssue ?? "Stream accounting and event order are valid",
        },
        {
          id: "usage_reported_both",
          name: "Usage input & output tokens reported in both non-stream and stream modes",
          passed:
            repIn !== undefined &&
            repOut !== undefined &&
            streamIn !== undefined &&
            streamOut !== undefined,
          severity: "error",
          expected: "inputTokens & outputTokens in both modes",
          actual: `nonStream=${JSON.stringify(nonStream.usage)}, stream=${JSON.stringify(streamResp.usage)}`,
          message:
            repIn !== undefined &&
            repOut !== undefined &&
            streamIn !== undefined &&
            streamOut !== undefined
              ? "Usage present in both non-stream and streaming responses"
              : "Missing input or output token counts in non-stream/stream mode",
        },
        {
          id: "no_token_inflation",
          ruleId: "LC-USAGE-001",
          name: `Reported token counts reconcile with ${effectiveTokenizerMethod} (${effectiveTokenizerConfidence})`,
          passed:
            nonStream.ok &&
            streamResp.ok &&
            !anomalies.some(
              (a) => a.includes("inflated") || a.includes("mismatch"),
            ),
          severity: "error",
          formula: "inDelta <= maxInDrift && outDelta <= maxOutDrift",
          threshold: `in <= ${Math.round(maxInDrift * 100)}%, out <= ${Math.round(maxOutDrift * 100)}%`,
          observedValue: `in=${inputDeltaRatio ?? "n/a"}, out=${worstOutputDeltaRatio ?? "n/a"}`,
          expected: `delta ratio <= ${Math.round(maxInDrift * 100)}% (input) / <= ${Math.round(maxOutDrift * 100)}% (output), stream consistent`,
          actual: `inDelta=${inputDeltaRatio ?? "n/a"}, streamInDelta=${streamInDelta ?? "n/a"}, outDelta=${outputDeltaRatio ?? "n/a"}, streamOutDelta=${streamOutDelta ?? "n/a"}`,
          message:
            anomalies.find(
              (a) => a.includes("inflated") || a.includes("mismatch"),
            ) ??
            `Token accounting aligns with ${effectiveTokenizerMethod} (${effectiveTokenizerConfidence}) across stream/non-stream modes`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-USAGE-001",
        assertions,
        waterfall: streamResp.waterfall,
        diagnostics: [nonStream.diagnostic, streamResp.diagnostic].filter(
          (d): d is NonNullable<typeof d> => Boolean(d),
        ),
        usage: mergeUsage(nonStream.usage, streamResp.usage, ctx.protocol),
        usageAudit,
      };
    },
  };
}

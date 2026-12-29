import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import { runFingerprintForensics } from "@llmcheck/fingerprint";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "./types.ts";

export function buildFingerprintSuiteCases(params: {
  protocol: ProtocolId;
  model: string;
}): SuiteCaseDefinition[] {
  const { protocol, model } = params;
  return [
    {
      suiteId: "fingerprint",
      caseId: `fingerprint.${protocol}.five_layer`,
      title: `[${protocol}] Six-engine model authenticity, logprobs, behavioral & anti-downgrade forensics`,
      protocol,
      driver: "raw",
      model,
      estimatedTokens: 3600,
      totalSteps: 8,
      run: async (ctx) => {
        const fpOpts = ctx.plan.fingerprint;
        const totalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        const report = await runFingerprintForensics({
          baseUrl: ctx.proxyBaseUrl,
          apiKey: ctx.apiKey,
          protocol: ctx.protocol,
          authScheme: ctx.authScheme,
          claimedModel: ctx.model,
          depth:
            fpOpts?.depth ??
            (ctx.plan.preset === "forensic" ? "forensic" : "standard"),
          samplesPerCell: fpOpts?.samplesPerCell ?? 5,
          maxSamplesPerCell: fpOpts?.maxSamplesPerCell,
          sprtEnabled: fpOpts?.sprtEnabled ?? true,
          enableLogprobs: fpOpts?.enableLogprobs ?? true,
          enableSequenceFingerprint: fpOpts?.enableSequenceFingerprint,
          sequenceProtocol: fpOpts?.sequenceProtocol,
          includeAbilityQuickCheck: fpOpts?.includeAbilityQuickCheck,
          enableBehavioral: fpOpts?.enableBehavioral ?? true,
          enableShortVsLong: fpOpts?.enableShortVsLong ?? true,
          enableLongContextSwapSequence: fpOpts?.enableLongContextSwapSequence,
          enableQuantizationCheck: fpOpts?.enableQuantizationCheck ?? true,
          contextProfile: fpOpts?.contextProfile,
          contextDepths: fpOpts?.contextDepths ?? [2000, 8000, 16000],
          batchConsistencyRuns: fpOpts?.batchConsistencyRuns ?? 4,
          seed: fpOpts?.seed,
          registry: ctx.fingerprintRegistry,
          maxJsdSameModel: ctx.rubric.thresholds.maxJsdSameModel,
          minContextLinearityR2: ctx.rubric.thresholds.minContextLinearityR2,
          dataDir: ctx.dataDir,
          signal: ctx.signal,
          onUsage: (u) => {
            totalUsage.inputTokens += u.inputTokens ?? 0;
            totalUsage.outputTokens += u.outputTokens ?? 0;
            totalUsage.totalTokens +=
              u.totalTokens ?? (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
            ctx.recordUsage?.(ctx.model, u);
          },
          onLayerProgress: ({ stepIndex, evidence, durationMs }) => {
            ctx.onStep?.({
              stepIndex,
              action: evidence.layer,
              toolCallsCount: 0,
              durationMs,
              ok: evidence.status !== "fail",
              summary: `[${evidence.layer}] ${evidence.status}: ${evidence.summary}`,
            });
          },
          getWireIds: () => ctx.getWireExchanges().map((w) => w.id),
        });

        const assertions: AssertionResult[] = report.layers.map((layer) => ({
          id: layer.layer,
          name: `Fingerprint ${layer.layer}`,
          passed: layer.status === "pass" || layer.status === "skipped",
          severity:
            layer.status === "fail"
              ? "critical"
              : layer.status === "warn"
                ? "warning"
                : "info",
          expected: "pass",
          actual: `${layer.status} (conf=${layer.confidence})`,
          message: layer.summary,
        }));

        const activeLayerCount = report.layers.filter(
          (l) => l.status !== "skipped",
        ).length;
        const allLayersSkipped = activeLayerCount === 0;
        const abortedMidRun = Boolean(ctx.signal?.aborted);
        const wireList = ctx.getWireExchanges();
        const hadOnlyErrorWires =
          wireList.length > 0 &&
          wireList.every(
            (w) => w.statusCode === undefined || w.statusCode >= 400,
          );

        assertions.push({
          id: "verdict_gate",
          name: "Overall model authenticity verdict",
          passed: allLayersSkipped
            ? false
            : report.verdict === "verified_genuine" ||
              report.verdict === "likely_genuine" ||
              report.verdict === "inconclusive",
          severity: allLayersSkipped
            ? hadOnlyErrorWires
              ? "critical"
              : "warning"
            : report.verdict === "confirmed_tampered_or_substituted"
              ? "critical"
              : report.verdict === "suspicious"
                ? "warning"
                : "info",
          expected: "verified_genuine or likely_genuine",
          actual: allLayersSkipped
            ? abortedMidRun
              ? "interrupted (0 active layers)"
              : "all layers skipped (0 active layers)"
            : `${report.verdict} (score=${report.authenticityScore}, fullBlood=${report.fullBloodScore ?? report.authenticityScore}, conf=${report.confidence})`,
          message: allLayersSkipped
            ? abortedMidRun
              ? "Fingerprint verification interrupted before any layer completed (run aborted or budget limit exceeded)"
              : hadOnlyErrorWires
                ? `All fingerprint probes failed (0/ ${wireList.length} HTTP 2xx — verify model "${ctx.model}" exists on target)`
                : "No fingerprint verification layers produced evidence (all layers skipped)"
            : report.flags.length > 0
              ? `Authenticity flags: ${report.flags.join(", ")}`
              : `Verdict: ${report.verdict} (top candidate: ${report.topCandidates[0]?.modelId ?? "n/a"}, fullBlood=${report.fullBloodScore ?? report.authenticityScore}/100)`,
        });

        return {
          status: deriveStatusFromAssertions(assertions),
          ruleId: "LC-FP-001",
          assertions,
          usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
          fingerprintReport: report,
          metrics: {
            verdict: report.verdict,
            authenticityScore: report.authenticityScore,
            fullBloodScore: report.fullBloodScore,
            confidence: report.confidence,
            flags: report.flags,
            topCandidates: report.topCandidates,
            statisticalSummary: report.statisticalSummary,
          },
        };
      },
    },
  ];
}

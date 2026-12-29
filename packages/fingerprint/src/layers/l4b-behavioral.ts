import type { FingerprintLayerEvidence } from "@llmcheck/spec";
import {
  BEHAVIORAL_PROBES,
  compareBehavioralFeatures,
  extractBehavioralFeatures,
} from "../behavioral.ts";
import { QUANTIZATION_JITTER_PROBES } from "../probes.ts";
import {
  sendWithReasoningRetry,
  summarizeQuantizationAnswers,
} from "../probe-utils.ts";
import { round4 } from "../stats.ts";
import type { FingerprintLayerContext } from "./context.ts";

export interface BehavioralQuantizationResult {
  readonly evidence: FingerprintLayerEvidence;
  readonly modelScores: Map<string, number>;
  readonly extractedFeatures: Record<string, number>;
  readonly behavioralSimilarity?: number;
  readonly quantizationConsistency?: number;
  readonly canaryPassRate?: number;
}

/**
 * Engine 4 (L4b): ModelDial / LLMmap Behavioral & Stylistic Fingerprinting +
 * Temperature=0 Quantization Determinism / Precision-Loss Probe.
 */
export async function runBehavioralQuantizationLayer(
  ctx: FingerprintLayerContext,
): Promise<BehavioralQuantizationResult> {
  const { options, claimedProfile, flags, send, snapWires } = ctx;
  const wBefore = snapWires().length;
  const modelScores = new Map<string, number>();

  const runBehavioral =
    options.enableBehavioral !== false && options.depth !== "quick";
  const runQuant =
    options.enableQuantizationCheck !== false && options.depth !== "quick";

  if ((!runBehavioral && !runQuant) || options.signal?.aborted) {
    const abortedEarly = Boolean(
      (runBehavioral || runQuant) && options.signal?.aborted,
    );
    return {
      evidence: {
        layer: "L4b_behavioral_quantization",
        status: "skipped",
        weight: 0,
        confidence: 0,
        summary: abortedEarly
          ? "Behavioral & quantization checks interrupted before probing (run aborted or budget limit reached)"
          : "Behavioral & quantization jitter checks skipped in quick depth or disabled",
        details: abortedEarly ? { aborted: true } : {},
        wireIds: [],
      },
      modelScores,
      extractedFeatures: {},
    };
  }

  // 1. Behavioral / stylistic / token-trap probes (P5..P8)
  const behavioralResponses: Record<string, string> = {};
  let behavioralOk = 0;
  let proseMaxTokens = 256;
  if (runBehavioral) {
    const proseProbes = BEHAVIORAL_PROBES.filter(
      (p) => p.category !== "single_token",
    );
    for (const probe of proseProbes) {
      if (options.signal?.aborted) break;
      const { response: resp, effectiveMaxTokens } =
        await sendWithReasoningRetry(
          send,
          {
            protocol: options.protocol,
            model: options.claimedModel,
            messages: [{ role: "user", content: probe.prompt }],
            maxTokens: proseMaxTokens,
            temperature: 0,
          },
          2048,
          options.signal,
        );
      proseMaxTokens = effectiveMaxTokens;
      if (resp.ok && resp.text.trim().length > 0) {
        behavioralResponses[probe.id] = resp.text;
        behavioralOk += 1;
      }
    }
  }

  const extractedFeatures =
    behavioralOk > 0 ? extractBehavioralFeatures(behavioralResponses) : {};

  if (behavioralOk >= 2) {
    for (const profile of options.registry.list()) {
      if (!profile.behavioralFeatures) continue;
      modelScores.set(
        profile.modelId,
        compareBehavioralFeatures(
          extractedFeatures,
          profile.behavioralFeatures,
        ),
      );
    }
  }

  // 2. Temperature=0 Quantization Determinism & Precision Canary probes
  const repeats = options.depth === "forensic" ? 4 : 3;
  const quantProbes =
    options.depth === "forensic"
      ? QUANTIZATION_JITTER_PROBES
      : QUANTIZATION_JITTER_PROBES.slice(0, 2);

  let consistencySum = 0;
  let consistencyMeasured = 0;
  let canaryPassed = 0;
  let canaryTotal = 0;
  const quantDetails: Array<{
    id: string;
    determinismRate: number;
    distinctOutputs: number;
    canaryOk: boolean;
  }> = [];

  let quantMaxTokens = 256;
  if (runQuant) {
    for (const qProbe of quantProbes) {
      if (options.signal?.aborted) break;
      const answers: string[] = [];
      for (let r = 0; r < repeats; r++) {
        if (options.signal?.aborted) break;
        const { response: resp, effectiveMaxTokens } =
          await sendWithReasoningRetry(
            send,
            {
              protocol: options.protocol,
              model: options.claimedModel,
              messages: [{ role: "user", content: qProbe.prompt }],
              maxTokens: quantMaxTokens,
              temperature: 0,
              seed: 42,
            },
            2048,
            options.signal,
          );
        quantMaxTokens = effectiveMaxTokens;
        if (resp.ok && resp.text.trim().length > 0) {
          answers.push(resp.text.trim());
        }
      }
      if (answers.length >= 2) {
        const { determinismRate, modalAnswer, distinctOutputs } =
          summarizeQuantizationAnswers(answers);
        consistencySum += determinismRate;
        consistencyMeasured += 1;
        const canaryOk = qProbe.verify ? qProbe.verify(modalAnswer) : true;
        if (qProbe.verify) {
          canaryTotal += 1;
          if (canaryOk) canaryPassed += 1;
        }
        quantDetails.push({
          id: qProbe.id,
          determinismRate,
          distinctOutputs,
          canaryOk,
        });
      }
    }
  }

  const wireIds = snapWires().slice(wBefore);
  if (behavioralOk === 0 && consistencyMeasured === 0) {
    return {
      evidence: {
        layer: "L4b_behavioral_quantization",
        status: "skipped",
        weight: 0,
        confidence: 0,
        summary: "Behavioral & quantization probes returned no 2xx responses",
        details: {},
        wireIds,
      },
      modelScores,
      extractedFeatures,
    };
  }

  const quantizationConsistency =
    consistencyMeasured > 0
      ? round4(consistencySum / consistencyMeasured)
      : undefined;
  const canaryPassRate =
    canaryTotal > 0 ? round4(canaryPassed / canaryTotal) : undefined;
  const behavioralSimilarity =
    claimedProfile?.behavioralFeatures && behavioralOk >= 2
      ? compareBehavioralFeatures(
          extractedFeatures,
          claimedProfile.behavioralFeatures,
        )
      : undefined;

  const issues: string[] = [];
  let status: FingerprintLayerEvidence["status"] = "pass";

  if (quantizationConsistency !== undefined && quantizationConsistency < 0.67) {
    flags.push("quantization_jitter_detected");
    issues.push(
      `High temperature=0 non-determinism (consistency=${quantizationConsistency}) — suspected quantization instability or heterogeneous backend pool`,
    );
    status = "warn";
  }

  if (
    canaryPassRate !== undefined &&
    canaryPassRate < 0.5 &&
    claimedProfile?.quantizationBaseline?.canaryPassRate !== undefined &&
    claimedProfile.quantizationBaseline.canaryPassRate >= 0.9
  ) {
    flags.push("quantization_precision_loss");
    issues.push(
      `Precision canary pass rate dropped to ${Math.round(canaryPassRate * 100)}% (baseline >= 90%)`,
    );
    status = "warn";
  }

  if (
    behavioralSimilarity !== undefined &&
    claimedProfile?.source === "calibrated-official" &&
    behavioralSimilarity < 0.55
  ) {
    flags.push("behavioral_style_drift");
    issues.push(
      `Behavioral/stylistic vector diverged from calibrated "${claimedProfile.modelId}" (sim=${behavioralSimilarity})`,
    );
    status = "warn";
  }

  const summary =
    issues.length === 0
      ? `Behavioral & quantization checks nominal (styleSim=${behavioralSimilarity ?? "n/a"}, temp0Consistency=${quantizationConsistency ?? "n/a"}, canary=${canaryPassRate ?? "n/a"})`
      : issues.join("; ");

  return {
    evidence: {
      layer: "L4b_behavioral_quantization",
      status,
      weight: 0.1,
      confidence:
        behavioralSimilarity !== undefined ||
        quantizationConsistency !== undefined
          ? 0.72
          : 0.4,
      summary,
      details: {
        behavioralOk,
        extractedFeatures,
        behavioralSimilarity,
        quantizationConsistency,
        canaryPassRate,
        quantDetails,
      },
      wireIds,
    },
    modelScores,
    extractedFeatures,
    behavioralSimilarity,
    quantizationConsistency,
    canaryPassRate,
  };
}

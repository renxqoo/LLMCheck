import type {
  CellDistribution,
  FingerprintLayerEvidence,
} from "@llmcheck/spec";
import { selectLogprobProbesForDepth } from "../probes.ts";
import {
  jensenShannonDivergence,
  logprobsToDistribution,
  round4,
  symmetricKlDivergence,
} from "../stats.ts";
import type { FingerprintLayerContext } from "./context.ts";

export interface LogprobLayerResult {
  readonly evidence: FingerprintLayerEvidence;
  readonly observedPriors: Record<string, CellDistribution>;
  readonly modelScores: Map<string, number>;
  readonly meanKl?: number;
  readonly meanJsd?: number;
  readonly meanTopMargin?: number;
  readonly meanEntropy?: number;
}

/**
 * Engine 0: Exact Top-K Logprob Distribution & Entropy Fingerprinting.
 * A single request with `logprobs=true, top_logprobs=20` provides ~50-200x higher
 * statistical power than blind token sampling and cleanly separates close variants
 * and quantized deployments.
 */
export async function runLogprobLayer(
  ctx: FingerprintLayerContext,
): Promise<LogprobLayerResult> {
  const { options, claimedProfile, flags, send, snapWires } = ctx;
  const wBefore = snapWires().length;
  const modelScores = new Map<string, number>();

  if (
    options.enableLogprobs === false ||
    options.protocol === "anthropic-messages" ||
    options.signal?.aborted
  ) {
    return {
      evidence: {
        layer: "L0_logprob_distribution",
        status: "skipped",
        weight: 0,
        confidence: 0,
        summary:
          options.protocol === "anthropic-messages"
            ? "Anthropic Messages protocol does not expose token logprobs"
            : "Logprob fingerprinting disabled or aborted",
        details: {},
        wireIds: [],
      },
      observedPriors: {},
      modelScores,
    };
  }

  const probes = selectLogprobProbesForDepth(options.depth);
  const observedPriors: Record<string, CellDistribution> = {};
  const margins: number[] = [];
  const entropies: number[] = [];
  let supportedCount = 0;

  for (const probe of probes) {
    if (options.signal?.aborted) break;
    const resp = await send({
      protocol: options.protocol,
      model: options.claimedModel,
      messages: [{ role: "user", content: probe.prompt }],
      maxTokens: 16,
      maxTokensField: "auto",
      temperature: 1.0,
      logprobs: true,
      topLogprobs: 20,
    });
    if (!resp.ok) {
      // Stop probing immediately on first 400/422 indicating endpoint rejects logprobs
      if (
        supportedCount === 0 &&
        (resp.statusCode === 400 || resp.statusCode === 422)
      ) {
        break;
      }
      continue;
    }
    const firstEntry = resp.logprobs?.[0];
    // Require genuine multi-token top_logprobs (>= 2 candidates) so degenerate 1-hot
    // chosen-only responses never produce false hard-tamper verdicts.
    if (
      !firstEntry ||
      !firstEntry.topLogprobs ||
      firstEntry.topLogprobs.length < 2
    ) {
      if (supportedCount === 0) break;
      continue;
    }
    const parsed = logprobsToDistribution(firstEntry);
    if (Object.keys(parsed.dist).length === 0) continue;
    supportedCount += 1;
    observedPriors[probe.id] = parsed.dist;
    margins.push(parsed.topMargin);
    entropies.push(parsed.entropy);
  }

  const wireIds = snapWires().slice(wBefore);
  if (supportedCount === 0) {
    return {
      evidence: {
        layer: "L0_logprob_distribution",
        status: "skipped",
        weight: 0,
        confidence: 0,
        summary:
          "Endpoint did not return token logprobs; falling back cleanly to sampling & behavioral engines",
        details: { attemptedProbes: probes.length },
        wireIds,
      },
      observedPriors,
      modelScores,
    };
  }

  const meanTopMargin = round4(
    margins.reduce((a, b) => a + b, 0) / margins.length,
  );
  const meanEntropy = round4(
    entropies.reduce((a, b) => a + b, 0) / entropies.length,
  );

  // Score all registry profiles that have logprobPriors
  const ranked: Array<{
    modelId: string;
    meanJsd: number;
    meanKl: number;
    compared: number;
  }> = [];
  for (const profile of options.registry.list()) {
    if (!profile.logprobPriors) continue;
    let jsdSum = 0;
    let klSum = 0;
    let compared = 0;
    for (const [probeId, obsDist] of Object.entries(observedPriors)) {
      const refDist = profile.logprobPriors[probeId];
      if (!refDist || Object.keys(refDist).length === 0) continue;
      jsdSum += jensenShannonDivergence(obsDist, refDist);
      klSum += symmetricKlDivergence(obsDist, refDist, 1e-4);
      compared += 1;
    }
    if (compared > 0) {
      const mJsd = round4(jsdSum / compared);
      const mKl = round4(klSum / compared);
      ranked.push({
        modelId: profile.modelId,
        meanJsd: mJsd,
        meanKl: mKl,
        compared,
      });
      modelScores.set(
        profile.modelId,
        round4(1 - Math.sqrt(Math.max(0, Math.min(1, mJsd)))),
      );
    }
  }
  ranked.sort((a, b) => a.meanJsd - b.meanJsd);

  const claimedEval = claimedProfile
    ? ranked.find((r) => r.modelId === claimedProfile.modelId)
    : undefined;
  const best = ranked[0];

  if (!claimedProfile || !claimedEval) {
    return {
      evidence: {
        layer: "L0_logprob_distribution",
        status: "skipped",
        weight: 0,
        confidence: 0.25,
        summary: `Captured exact logprobs on ${supportedCount} probes (meanTopMargin=${meanTopMargin}, H=${meanEntropy} bits), but "${options.claimedModel}" has no logprob baseline yet (closest: ${best?.modelId ?? "none"})`,
        details: {
          supportedCount,
          meanTopMargin,
          meanEntropy,
          topLogprobMatches: ranked.slice(0, 3),
        },
        wireIds,
      },
      observedPriors,
      modelScores,
      meanTopMargin,
      meanEntropy,
    };
  }

  // Gate hard-tamper enforcement:
  // - Calibrated official profiles enforce exact JSD <= 0.42 or cross-model closer match.
  // - Built-in open profiles only escalate to hard tamper when another model matches
  //   tightly (bestJsd <= 0.12) while claimed diverges sharply (gap >= 0.25); otherwise warn.
  const isCalibrated = claimedProfile.source === "calibrated-official";
  const otherClearlyCloser =
    best !== undefined &&
    best.modelId !== claimedProfile.modelId &&
    (isCalibrated
      ? claimedEval.meanJsd - best.meanJsd >= 0.12 && claimedEval.meanJsd > 0.22
      : claimedEval.meanJsd - best.meanJsd >= 0.25 && best.meanJsd <= 0.12);

  let status: FingerprintLayerEvidence["status"] = "pass";
  let summary = `Exact logprob distribution aligns with "${claimedProfile.modelId}" (JSD=${claimedEval.meanJsd}, symKL=${claimedEval.meanKl} bits, margin=${meanTopMargin})`;

  if (otherClearlyCloser || (isCalibrated && claimedEval.meanJsd > 0.42)) {
    status = "fail";
    flags.push("logprob_distribution_mismatch");
    if (otherClearlyCloser) {
      flags.push("behavioral_substitution_detected");
    }
    summary = `Exact logprob distribution diverges sharply from "${claimedProfile.modelId}" (JSD=${claimedEval.meanJsd}, symKL=${claimedEval.meanKl}); closest match is "${best?.modelId}" (JSD=${best?.meanJsd})`;
  } else if (claimedEval.meanJsd > 0.2) {
    status = "warn";
    summary = `Moderate exact logprob shift vs "${claimedProfile.modelId}" (JSD=${claimedEval.meanJsd}, symKL=${claimedEval.meanKl}) — possible quantization, snapshot update, or uncalibrated built-in prior`;
  }

  // Margin collapse check against calibrated quantization baseline
  const baseMargin = claimedProfile.quantizationBaseline?.meanTopMargin;
  if (
    claimedProfile.source === "calibrated-official" &&
    baseMargin !== undefined &&
    baseMargin > 0.15 &&
    meanTopMargin < baseMargin * 0.55
  ) {
    flags.push("quantization_margin_collapse");
    if (status === "pass") status = "warn";
    summary += `; logprob top-1/top-2 margin collapsed (${meanTopMargin} vs baseline ${baseMargin})`;
  }

  return {
    evidence: {
      layer: "L0_logprob_distribution",
      status,
      weight: 0.32,
      confidence: Math.min(0.97, 0.72 + supportedCount * 0.03),
      summary,
      details: {
        supportedCount,
        claimedJsd: claimedEval.meanJsd,
        claimedSymKl: claimedEval.meanKl,
        bestMatch: best,
        meanTopMargin,
        meanEntropy,
        topLogprobMatches: ranked.slice(0, 3),
      },
      wireIds,
    },
    observedPriors,
    modelScores,
    meanKl: claimedEval.meanKl,
    meanJsd: claimedEval.meanJsd,
    meanTopMargin,
    meanEntropy,
  };
}

import type {
  CellDistribution,
  FingerprintLayerEvidence,
  ModelMatchCandidate,
} from "@llmcheck/spec";
import {
  averageCellJsd,
  countsToDistribution,
  jsdToSimilarity,
} from "../jsd.ts";
import { sendWithReasoningRetry } from "../probe-utils.ts";
import { normalizeSingleTokenAnswer, selectCellsForDepth } from "../probes.ts";
import {
  createSeededRng,
  evaluateSprt,
  permutationTestJsd,
  round4,
  smoothedJsd,
  smoothedJsdCeiling,
} from "../stats.ts";
import type { FingerprintLayerContext } from "./context.ts";

export interface SingleTokenLayerResult {
  readonly evidence: FingerprintLayerEvidence;
  readonly observedCells: Record<string, CellDistribution>;
  readonly rawSamplesByCell: Record<string, string[]>;
  readonly modelScores: Map<string, number>;
  readonly singleTokenCandidates: ModelMatchCandidate[];
  readonly meanRawJsd?: number;
  readonly meanSmoothedJsd?: number;
  readonly bootstrapCi95?: [number, number];
  readonly splitHalfJsd?: number;
  readonly splitHalfPValue?: number;
  readonly sprtDecision?: "accept_same" | "reject_different" | "continue";
}

/**
 * Layer 3: Multilingual Single-Token Distribution Fingerprint (One Token Is Enough)
 * upgraded with:
 * - Dirichlet-smoothed JSD (reduces small-sample bias)
 * - Wald SPRT adaptive sequential sampling (stops early when unambiguous, extends when borderline)
 * - Non-parametric Bootstrap 95% confidence interval
 * - Split-half permutation consistency check
 */
export async function runSingleTokenLayer(
  ctx: FingerprintLayerContext,
): Promise<SingleTokenLayerResult> {
  const { options, claimedProfile, flags, send, snapWires } = ctx;
  const l3Before = snapWires().length;
  const cells = selectCellsForDepth(options.depth);
  const observedCells: Record<string, CellDistribution> = {};
  const rawSamplesByCell: Record<string, string[]> = {};
  const countsByCell: Record<string, Record<string, number>> = {};
  let totalSamples = 0;

  const baseSamples = Math.max(2, options.samplesPerCell);
  const sprtEnabled =
    options.sprtEnabled !== false && options.depth !== "quick";
  const maxSamples = sprtEnabled
    ? Math.max(
        baseSamples,
        options.maxSamplesPerCell ??
          (options.depth === "forensic" ? 16 : Math.min(12, baseSamples + 4)),
      )
    : baseSamples;

  let lastSprtDecision: "accept_same" | "reject_different" | "continue" =
    "continue";
  let cellMaxTokens = 256;

  for (const cell of cells) {
    const counts: Record<string, number> = Object.create(null);
    const samples: string[] = [];
    const refDist = claimedProfile?.singleTokenCells[cell.id];

    for (let s = 0; s < maxSamples; s++) {
      if (options.signal?.aborted) break;
      const { response: resp, effectiveMaxTokens } =
        await sendWithReasoningRetry(
          send,
          {
            protocol: options.protocol,
            model: options.claimedModel,
            messages: [{ role: "user", content: cell.prompt }],
            maxTokens: cellMaxTokens,
            temperature: 1.0,
          },
          1024,
          options.signal,
        );
      cellMaxTokens = effectiveMaxTokens;
      if (!resp.ok) continue;
      const token = normalizeSingleTokenAnswer(cell, resp.text);
      counts[token] = (counts[token] ?? 0) + 1;
      samples.push(token);
      totalSamples += 1;

      // Gate SPRT early-stopping on valid collected samples (not failed loop iterations),
      // scaling h0/h1 AND sigma jointly by cellCeiling so LLR stays scale-invariant across (n, K).
      if (samples.length >= baseSamples) {
        if (!sprtEnabled || !refDist) break;
        const activeKeys = new Set([
          ...Object.keys(counts),
          ...Object.keys(refDist),
        ]);
        const cellCeiling = smoothedJsdCeiling(
          samples.length,
          activeKeys.size,
          0.5,
        );
        const cellSmoothed = smoothedJsd(counts, refDist, 0.5);
        const sprt = evaluateSprt({
          observedJsd: cellSmoothed,
          sampleCount: samples.length,
          h0Mean: 0.14 * cellCeiling,
          h1Mean: 0.45 * cellCeiling,
          sigma: 0.28 * cellCeiling,
        });
        lastSprtDecision = sprt.decision;
        if (sprt.decision !== "continue") break;
      }
    }

    countsByCell[cell.id] = counts;
    rawSamplesByCell[cell.id] = samples;
    observedCells[cell.id] = countsToDistribution(counts);
  }

  const allProfiles = options.registry.list();
  const modelScores = new Map<string, number>();
  const computeProfileNormalizedSmoothedJsd = (
    refCells: Record<string, CellDistribution>,
  ): { meanNormJsd: number; meanSmoothedJsd: number; compared: number } => {
    let normSum = 0;
    let rawSmoothedSum = 0;
    let count = 0;
    for (const [cellId, refDist] of Object.entries(refCells)) {
      const counts = countsByCell[cellId];
      const samples = rawSamplesByCell[cellId];
      if (!counts || !samples || samples.length === 0) continue;
      if (Object.keys(refDist).length === 0) continue;
      const activeKeys = new Set([
        ...Object.keys(counts),
        ...Object.keys(refDist),
      ]);
      const sJsd = smoothedJsd(counts, refDist, 0.5);
      const ceil = smoothedJsdCeiling(samples.length, activeKeys.size, 0.5);
      rawSmoothedSum += sJsd;
      normSum += Math.min(1, sJsd / ceil);
      count += 1;
    }
    return {
      meanNormJsd: count > 0 ? round4(normSum / count) : 1,
      meanSmoothedJsd: count > 0 ? round4(rawSmoothedSum / count) : 1,
      compared: count,
    };
  };

  const singleTokenCandidates: ModelMatchCandidate[] = allProfiles
    .map((profile) => {
      // Rank candidates using ceiling-normalized Dirichlet-smoothed JSD so profiles with
      // different support sizes K (e.g. K=4 built-ins vs K=20 calibrated) are directly comparable.
      const { meanNormJsd } = computeProfileNormalizedSmoothedJsd(
        profile.singleTokenCells,
      );
      const sim = jsdToSimilarity(meanNormJsd);
      modelScores.set(profile.modelId, sim);
      return {
        modelId: profile.modelId,
        family: profile.family,
        jsdDistance: meanNormJsd,
        similarity: sim,
        engineScores: { singleToken: sim },
      };
    })
    .sort((a, b) => a.jsdDistance - b.jsdDistance);

  const topCandidates = singleTokenCandidates.slice(0, 3);
  const claimedMatch = claimedProfile
    ? singleTokenCandidates.find((c) => c.modelId === claimedProfile.modelId)
    : undefined;
  const bestMatch = topCandidates[0];
  const wireIds = snapWires().slice(l3Before);

  if (!claimedProfile || totalSamples < 4) {
    const abortedEarly = Boolean(options.signal?.aborted && totalSamples < 4);
    return {
      evidence: {
        layer: "L3_single_token_jsd",
        status: "skipped",
        weight: 0.25,
        confidence: 0.2,
        summary: abortedEarly
          ? `Single-token distribution interrupted (${totalSamples} sample(s) collected; run aborted or budget limit reached)`
          : claimedProfile
            ? `Insufficient single-token samples (${totalSamples})`
            : `No reference fingerprint baseline found for "${options.claimedModel}" (run calibrate to build one); closest known: ${bestMatch?.modelId ?? "none"}`,
        details: {
          totalSamples,
          observedCells,
          topCandidates,
          ...(abortedEarly ? { aborted: true } : {}),
        },
        wireIds,
      },
      observedCells,
      rawSamplesByCell,
      modelScores,
      singleTokenCandidates,
    };
  }

  let smoothedSum = 0;
  let ceilingSum = 0;
  let comparedSmoothed = 0;
  let comparedSamples = 0;
  const seedBase = options.seed ?? 0x424242;
  let splitHalfJsd: number | undefined;
  let splitHalfPValue: number | undefined;
  const bootInputs: Array<{ samples: string[]; refDist: CellDistribution }> =
    [];

  for (const cell of cells) {
    const refDist = claimedProfile.singleTokenCells[cell.id];
    const samples = rawSamplesByCell[cell.id] ?? [];
    const counts = countsByCell[cell.id] ?? {};
    if (!refDist || Object.keys(refDist).length === 0 || samples.length === 0) {
      continue;
    }
    const activeKeys = new Set([
      ...Object.keys(counts),
      ...Object.keys(refDist),
    ]);
    const sJsd = smoothedJsd(counts, refDist, 0.5);
    smoothedSum += sJsd;
    ceilingSum += smoothedJsdCeiling(samples.length, activeKeys.size, 0.5);
    comparedSmoothed += 1;
    comparedSamples += samples.length;
    bootInputs.push({ samples, refDist });

    // Compute split-half permutation check once (reused by L4 to avoid duplicate Monte Carlo)
    if (splitHalfPValue === undefined && samples.length >= 6) {
      const half = Math.floor(samples.length / 2);
      const perm = permutationTestJsd(
        samples.slice(0, half),
        samples.slice(half),
        { permutations: 200, seed: seedBase ^ 0x1111 },
      );
      splitHalfJsd = perm.observedJsd;
      splitHalfPValue = perm.pValue;
    }
  }

  // Joint single-layer multi-cell bootstrap for the aggregate mean smoothed JSD
  // (one with-replacement resample per cell per outer iteration avoids both nested variance collapse and O(B*B_in*M) CPU spikes)
  let bootstrapCi95: [number, number] | undefined;
  if (bootInputs.length > 0) {
    const bootIters = 120;
    const rng = createSeededRng(seedBase);
    const aggReplicates: number[] = [];
    for (let b = 0; b < bootIters; b++) {
      let repSum = 0;
      for (let cIdx = 0; cIdx < bootInputs.length; cIdx++) {
        const { samples, refDist } = bootInputs[cIdx]!;
        const n = samples.length;
        const resampledCounts: Record<string, number> = Object.create(null);
        if (n < 2) {
          for (const tok of samples) {
            resampledCounts[tok] = (resampledCounts[tok] ?? 0) + 1;
          }
        } else {
          for (let i = 0; i < n; i++) {
            const tok = samples[Math.floor(rng.next() * n)]!;
            resampledCounts[tok] = (resampledCounts[tok] ?? 0) + 1;
          }
        }
        repSum += smoothedJsd(resampledCounts, refDist, 0.5);
      }
      aggReplicates.push(round4(repSum / bootInputs.length));
    }
    aggReplicates.sort((a, b) => a - b);
    const lo = Math.floor(0.025 * (aggReplicates.length - 1));
    const hi = Math.ceil(0.975 * (aggReplicates.length - 1));
    bootstrapCi95 = [aggReplicates[lo]!, aggReplicates[hi]!];
  }

  const rawClaimedJsd = averageCellJsd(
    observedCells,
    claimedProfile.singleTokenCells,
  ).meanJsd;
  const meanSmoothedJsd =
    comparedSmoothed > 0
      ? round4(smoothedSum / comparedSmoothed)
      : rawClaimedJsd;
  const meanCeiling = comparedSmoothed > 0 ? ceilingSum / comparedSmoothed : 1;
  const claimedNormJsd =
    claimedMatch?.jsdDistance ??
    round4(Math.min(1, meanSmoothedJsd / meanCeiling));

  // Evaluate overall SPRT strictly on samples from compared baseline cells (never uncompared cells),
  // scaling h0/h1 AND sigma jointly by `meanCeiling` so LLR is invariant to finite-sample smoothing
  // compression, and return `undefined` when SPRT is explicitly disabled.
  const overallSprt =
    sprtEnabled && comparedSamples > 0
      ? evaluateSprt({
          observedJsd: meanSmoothedJsd,
          sampleCount: comparedSamples,
          h0Mean: 0.14 * meanCeiling,
          h1Mean: 0.45 * meanCeiling,
          sigma: 0.28 * meanCeiling,
        })
      : undefined;
  const effectiveSprt = sprtEnabled
    ? (overallSprt?.decision ?? lastSprtDecision)
    : undefined;

  const bestNormJsd = bestMatch?.jsdDistance ?? 1;
  const maxJsdWarn = options.maxJsdSameModel ?? 0.35;
  const failThreshold = Math.max(0.55, maxJsdWarn + 0.15);
  const otherMuchCloser =
    bestMatch !== undefined &&
    bestMatch.modelId !== claimedProfile.modelId &&
    claimedNormJsd - bestNormJsd >= 0.14 &&
    claimedNormJsd > maxJsdWarn;

  let status: FingerprintLayerEvidence["status"] = "pass";
  let confidence = Math.min(0.92, 0.6 + comparedSamples / 80);
  let summary = `Single-token distribution aligns with "${claimedProfile.modelId}" (smoothedJSD=${meanSmoothedJsd}, normJSD=${claimedNormJsd}, rawJSD=${rawClaimedJsd}, CI95=[${bootstrapCi95?.[0] ?? 0},${bootstrapCi95?.[1] ?? 0}], sim=${claimedMatch?.similarity ?? 0})`;

  if (otherMuchCloser || claimedNormJsd > failThreshold) {
    flags.push("behavioral_substitution_detected");
    status = "fail";
    confidence = Math.min(0.95, 0.55 + comparedSamples / 100);
    summary = `Single-token distribution diverges from "${claimedProfile.modelId}" (smoothedJSD=${meanSmoothedJsd}, normJSD=${claimedNormJsd}, rawJSD=${rawClaimedJsd}); closest match is "${bestMatch?.modelId}" (normJSD=${bestNormJsd})`;
  } else if (claimedNormJsd > maxJsdWarn) {
    status = "warn";
    confidence = 0.65;
    summary = `Moderate distribution drift vs "${claimedProfile.modelId}" (smoothedJSD=${meanSmoothedJsd}, normJSD=${claimedNormJsd}, rawJSD=${rawClaimedJsd}) — possible quantization or sampling variance`;
  }

  return {
    evidence: {
      layer: "L3_single_token_jsd",
      status,
      weight: 0.3,
      confidence,
      summary,
      details: {
        totalSamples,
        comparedSamples,
        claimedJsd: meanSmoothedJsd,
        meanRawJsd: rawClaimedJsd,
        meanSmoothedJsd,
        bootstrapCi95,
        splitHalfPValue,
        ...(effectiveSprt !== undefined ? { sprtDecision: effectiveSprt } : {}),
        bestMatch,
        observedCells,
      },
      wireIds,
    },
    observedCells,
    rawSamplesByCell,
    modelScores,
    singleTokenCandidates,
    meanRawJsd: rawClaimedJsd,
    meanSmoothedJsd,
    bootstrapCi95,
    splitHalfJsd,
    splitHalfPValue,
    sprtDecision: effectiveSprt,
  };
}

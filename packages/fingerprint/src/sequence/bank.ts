import { createHash } from "node:crypto";
import { matchTierSafePrefix } from "../model-identity.ts";
import {
  POSITIONAL_WEIGHTS,
  SEQ_DIMENSION,
  columnMean,
  countSequenceNumbers,
  extractFourBlockFeatures,
  hellingerFeature,
  kNearestMeanSqDist,
  orderedBlockFeature,
  standardizeVector,
  subtractBasis,
  vecDot,
  vecMedian,
  vecNorm,
  vecZScore,
} from "./features.ts";
import {
  STARTER_ARCHETYPES,
  generateArchetypeSequence,
} from "./starter-archetypes.ts";

export { generateArchetypeSequence };

export interface BlockScalingParams {
  readonly mean: readonly number[];
  readonly scale: readonly number[];
}

export interface SequenceModelEntry {
  readonly modelId: string;
  readonly displayName: string;
  readonly family: string;
  readonly familyName: string;
  readonly responseCount: number;
  readonly source: "synced-open" | "custom-enrolled" | "builtin-starter";
  readonly mergedGroupId?: string;
}

export interface MergedGroupEntry {
  readonly id: string;
  readonly members: readonly string[];
  readonly label: string;
}

export interface SequenceDetectorBank {
  readonly schema: "llmcheck-seq-bank-v1";
  readonly bankSource: "synced-open" | "custom-enrolled" | "builtin-starter";
  readonly version: string;
  readonly builtAt: string;
  readonly sha256: string;
  readonly models: readonly SequenceModelEntry[];
  readonly mergedGroups: readonly MergedGroupEntry[];
  readonly fullParams: readonly [BlockScalingParams, BlockScalingParams];
  readonly headParams: readonly [BlockScalingParams, BlockScalingParams];
  readonly ldaWeights: readonly (readonly number[])[];
  readonly ldaBias: readonly number[];
  readonly references: readonly (readonly (readonly number[])[])[];
  readonly hellingerBank: {
    readonly mean: readonly number[];
    readonly scale: readonly number[];
    readonly nuisanceBasis: readonly (readonly number[])[];
    readonly centroids: readonly (readonly number[])[];
  };
  readonly orderedBank: {
    readonly mean: readonly number[];
    readonly scale: readonly number[];
    readonly nuisanceBasis: readonly (readonly number[])[];
    readonly centroids: readonly (readonly number[])[];
  };
  readonly positionalBank: {
    readonly blockParams: readonly [
      BlockScalingParams,
      BlockScalingParams,
      BlockScalingParams,
      BlockScalingParams,
    ];
    readonly centroids: readonly (readonly number[])[];
  };
  readonly supplementalBank: {
    readonly hellingerMean: readonly number[];
    readonly hellingerScale: readonly number[];
    readonly hellingerCentroids: readonly (readonly number[])[];
    readonly orderedMean: readonly number[];
    readonly orderedScale: readonly number[];
    readonly orderedCentroids: readonly (readonly number[])[];
  };
  readonly rerankProfiles?: readonly {
    readonly modelId: string;
    readonly meanTransitionVector: readonly number[];
    readonly crossConsistencyMean: number;
  }[];
  readonly blend: {
    readonly frequency: number;
    readonly positional: number;
  };
  readonly calibration: {
    readonly tau: number;
    readonly bindingSha256: string;
  };
}

export interface EnrolledModelDataset {
  readonly modelId: string;
  readonly displayName?: string;
  readonly family: string;
  readonly familyName?: string;
  readonly source?: "synced-open" | "custom-enrolled" | "builtin-starter";
  readonly sequences: readonly (readonly number[])[];
}

function fitScaling(rows: readonly (readonly number[])[]): BlockScalingParams {
  const mean = columnMean(rows);
  const cols = mean.length;
  const scale = new Array<number>(cols).fill(1);
  for (let j = 0; j < cols; j++) {
    let varSum = 0;
    for (let i = 0; i < rows.length; i++) {
      const d = rows[i]![j]! - mean[j]!;
      varSum += d * d;
    }
    scale[j] = Math.max(Math.sqrt(varSum / Math.max(1, rows.length)), 1e-6);
  }
  return { mean, scale };
}

/**
 * Estimates top-K orthogonal nuisance directions via power-iteration PCA
 * on within-model centered residuals (eliminating prompt/language/temperature noise).
 */
function estimateNuisanceBasis(
  residuals: readonly (readonly number[])[],
  components: number,
): number[][] {
  if (residuals.length < 4 || components <= 0) return [];
  const dim = residuals[0]!.length;
  const basis: number[][] = [];
  const deflated = residuals.map((r) => r.slice());

  for (let c = 0; c < components; c++) {
    let v = new Array<number>(dim);
    for (let j = 0; j < dim; j++) {
      v[j] = Math.sin((c + 1) * 13.37 + j * 0.71);
    }
    v = vecNorm(subtractBasis(v, basis));

    for (let iter = 0; iter < 12; iter++) {
      const next = new Array<number>(dim).fill(0);
      for (const row of deflated) {
        const proj = vecDot(row, v);
        for (let j = 0; j < dim; j++) next[j] = next[j]! + proj * row[j]!;
      }
      const nrm = Math.sqrt(vecDot(next, next));
      if (nrm < 1e-10) {
        v = [];
        break;
      }
      v = vecNorm(subtractBasis(next, basis));
    }

    if (v.length === dim) {
      let energy = 0;
      for (const row of deflated) {
        const p = vecDot(row, v);
        energy += p * p;
      }
      if (energy / deflated.length > 1e-5) {
        basis.push(v);
        for (const row of deflated) {
          const p = vecDot(row, v);
          for (let j = 0; j < dim; j++) row[j] = row[j]! - p * v[j]!;
        }
      }
    }
  }
  return basis;
}

export function transformPairBlocks(
  pair: readonly [readonly number[], readonly number[]],
  params: readonly [BlockScalingParams, BlockScalingParams],
): number[] {
  const h = vecNorm(
    standardizeVector(pair[0], params[0].mean, params[0].scale),
  );
  const o = vecNorm(
    standardizeVector(pair[1], params[1].mean, params[1].scale),
  );
  const wH = Math.sqrt(0.75);
  const wO = Math.sqrt(0.25);
  const out = new Array<number>(h.length + o.length);
  for (let i = 0; i < h.length; i++) out[i] = h[i]! * wH;
  for (let i = 0; i < o.length; i++) out[h.length + i] = o[i]! * wO;
  return out;
}

export function transformPositionalBlocks(
  blocks: readonly [
    readonly number[],
    readonly number[],
    readonly number[],
    readonly number[],
  ],
  params: readonly [
    BlockScalingParams,
    BlockScalingParams,
    BlockScalingParams,
    BlockScalingParams,
  ],
): number[] {
  const parts: number[] = [];
  for (let b = 0; b < 4; b++) {
    const unit = vecNorm(
      standardizeVector(blocks[b]!, params[b]!.mean, params[b]!.scale),
    );
    const w = Math.sqrt(POSITIONAL_WEIGHTS[b]!);
    for (let i = 0; i < unit.length; i++) parts.push(unit[i]! * w);
  }
  return parts;
}

/**
 * Trains a complete SequenceDetectorBank from enrolled model sequence sets.
 * Computes Hellinger/Ordered-Block scalers, within-model PCA nuisance subspaces,
 * shrinkage LDA weights, k-NN reference tensors, 4-block positional centroids,
 * supplemental ModelTrace centroids, leave-one-out merged groups, and CV temperature tau.
 */
export function trainSequenceDetectorBank(
  datasets: readonly EnrolledModelDataset[],
  opts?: {
    bankSource?: SequenceDetectorBank["bankSource"];
    version?: string;
    nuisanceComponents?: number;
  },
): SequenceDetectorBank {
  const validDatasets = datasets.filter((d) => d.sequences.length >= 2);
  if (validDatasets.length < 2) {
    throw new Error(
      "Sequence detector bank training requires at least 2 models with >= 2 sequences each",
    );
  }

  const perModelFull = validDatasets.map((d) =>
    d.sequences.map((seq) => extractFourBlockFeatures(seq)),
  );
  const perModelHead = validDatasets.map((d) =>
    d.sequences.map((seq) => {
      const head = seq.slice(0, 128);
      return [
        hellingerFeature(countSequenceNumbers(head)),
        orderedBlockFeature(head),
      ] as [number[], number[]];
    }),
  );

  const allH = perModelFull.flatMap((m) => m.map((b) => b[0]));
  const allO = perModelFull.flatMap((m) => m.map((b) => b[1]));
  const allP = perModelFull.flatMap((m) => m.map((b) => b[2]));
  const allD = perModelFull.flatMap((m) => m.map((b) => b[3]));
  const allHeadH = perModelHead.flatMap((m) => m.map((b) => b[0]));
  const allHeadO = perModelHead.flatMap((m) => m.map((b) => b[1]));

  const fullParams: [BlockScalingParams, BlockScalingParams] = [
    fitScaling(allH),
    fitScaling(allO),
  ];
  const headParams: [BlockScalingParams, BlockScalingParams] = [
    fitScaling(allHeadH),
    fitScaling(allHeadO),
  ];
  const posBlockParams: [
    BlockScalingParams,
    BlockScalingParams,
    BlockScalingParams,
    BlockScalingParams,
  ] = [fullParams[0], fullParams[1], fitScaling(allP), fitScaling(allD)];

  // Within-model centered residuals for nuisance subspace estimation
  const hResiduals: number[][] = [];
  const oResiduals: number[][] = [];
  for (const modelSamples of perModelFull) {
    const stdH = modelSamples.map((b) =>
      standardizeVector(b[0], fullParams[0].mean, fullParams[0].scale),
    );
    const stdO = modelSamples.map((b) =>
      standardizeVector(b[1], fullParams[1].mean, fullParams[1].scale),
    );
    const meanH = columnMean(stdH);
    const meanO = columnMean(stdO);
    for (const r of stdH) hResiduals.push(r.map((v, j) => v - meanH[j]!));
    for (const r of stdO) oResiduals.push(r.map((v, j) => v - meanO[j]!));
  }

  const nuisanceK = Math.min(opts?.nuisanceComponents ?? 3, 6);
  const hNuisance = estimateNuisanceBasis(hResiduals, nuisanceK);
  const oNuisance = estimateNuisanceBasis(oResiduals, Math.min(2, nuisanceK));

  const hCentroids: number[][] = [];
  const oCentroids: number[][] = [];
  const posCentroids: number[][] = [];
  const suppHCentroids: number[][] = [];
  const suppOCentroids: number[][] = [];
  const references: number[][][] = [];
  const headMeans: number[][] = [];
  const headAllCentered: number[][] = [];
  const rerankProfiles: Array<{
    modelId: string;
    meanTransitionVector: number[];
    crossConsistencyMean: number;
  }> = [];

  for (let mIdx = 0; mIdx < validDatasets.length; mIdx++) {
    const samples = perModelFull[mIdx]!;
    const headSamples = perModelHead[mIdx]!;

    const hProj = samples.map((b) =>
      vecNorm(
        subtractBasis(
          standardizeVector(b[0], fullParams[0].mean, fullParams[0].scale),
          hNuisance,
        ),
      ),
    );
    const oProj = samples.map((b) =>
      vecNorm(
        subtractBasis(
          standardizeVector(b[1], fullParams[1].mean, fullParams[1].scale),
          oNuisance,
        ),
      ),
    );
    hCentroids.push(vecNorm(columnMean(hProj)));
    oCentroids.push(vecNorm(columnMean(oProj)));

    // Supplemental ModelTrace centroids (direct standardized unit centroids without LDA)
    suppHCentroids.push(
      vecNorm(
        columnMean(
          samples.map((b) =>
            vecNorm(
              standardizeVector(b[0], fullParams[0].mean, fullParams[0].scale),
            ),
          ),
        ),
      ),
    );
    suppOCentroids.push(
      vecNorm(
        columnMean(
          samples.map((b) =>
            vecNorm(
              standardizeVector(b[1], fullParams[1].mean, fullParams[1].scale),
            ),
          ),
        ),
      ),
    );

    // Full pair references for k-NN
    const refs = samples.map((b) =>
      transformPairBlocks([b[0], b[1]], fullParams),
    );
    references.push(refs);

    // 4-block positional centroid
    const posVecs = samples.map((b) =>
      vecNorm(transformPositionalBlocks(b, posBlockParams)),
    );
    posCentroids.push(vecNorm(columnMean(posVecs)));

    // Head-128 embeddings for shrinkage LDA
    const headVecs = headSamples.map((pair) =>
      transformPairBlocks(pair, headParams),
    );
    const hMean = columnMean(headVecs);
    headMeans.push(hMean);
    for (const v of headVecs) {
      headAllCentered.push(v.map((x, j) => x - hMean[j]!));
    }

    // Rerank transition profile (Block 4 standardized)
    const dynUnit = samples.map((b) =>
      vecNorm(
        standardizeVector(
          b[3],
          posBlockParams[3].mean,
          posBlockParams[3].scale,
        ),
      ),
    );
    const meanDyn = vecNorm(columnMean(dynUnit));
    let pairSimSum = 0;
    let pairCount = 0;
    for (let i = 0; i < dynUnit.length; i++) {
      for (let j = i + 1; j < dynUnit.length; j++) {
        pairSimSum += vecDot(dynUnit[i]!, dynUnit[j]!);
        pairCount += 1;
      }
    }
    rerankProfiles.push({
      modelId: validDatasets[mIdx]!.modelId,
      meanTransitionVector: meanDyn,
      crossConsistencyMean: pairCount > 0 ? pairSimSum / pairCount : 0.5,
    });
  }

  // Diagonal shrinkage LDA: w_c = Sigma_shrunk^{-1} mu_c, b_c = -0.5 * mu_c^T w_c
  const headDim = headMeans[0]!.length;
  const diagVar = new Array<number>(headDim).fill(0);
  for (const r of headAllCentered) {
    for (let j = 0; j < headDim; j++) diagVar[j] = diagVar[j]! + r[j]! * r[j]!;
  }
  const avgVar =
    diagVar.reduce((s, v) => s + v, 0) /
    Math.max(1, headAllCentered.length * headDim);
  const shrinkage = 0.25;
  const invVar = diagVar.map((v) => {
    const sampleV = v / Math.max(1, headAllCentered.length);
    return 1 / Math.max((1 - shrinkage) * sampleV + shrinkage * avgVar, 1e-4);
  });

  const ldaWeights = headMeans.map((mu) => mu.map((m, j) => m * invVar[j]!));
  const ldaBias = headMeans.map((mu, i) => -0.5 * vecDot(mu, ldaWeights[i]!));

  // Detect near-identical merged confusion groups via leave-one-out relative k-NN distance (< 1.12)
  const mergedGroups: Array<{
    id: string;
    members: string[];
    label: string;
  }> = [];
  const modelToGroup = new Map<string, string>();
  const spreads = references.map((own) => {
    const loo = own.map((x, idx) =>
      kNearestMeanSqDist(
        x,
        own.filter((_, j) => j !== idx),
        Math.min(7, Math.max(1, own.length - 1)),
      ),
    );
    return Math.max(1e-6, vecMedian(loo));
  });

  // Union-find merges transitive bridge pairs cleanly without leaving stale group IDs
  const parent = new Map<string, string>();
  const findRoot = (id: string): string => {
    const p = parent.get(id);
    if (!p || p === id) return id;
    const root = findRoot(p);
    parent.set(id, root);
    return root;
  };
  const unionIds = (idA: string, idB: string): void => {
    const rA = findRoot(idA);
    const rB = findRoot(idB);
    if (rA !== rB) parent.set(rB, rA);
  };
  const touchedMerged = new Set<string>();

  for (let a = 0; a < validDatasets.length; a++) {
    for (let b = a + 1; b < validDatasets.length; b++) {
      const distAB =
        vecMedian(
          references[a]!.map((x) =>
            kNearestMeanSqDist(
              x,
              references[b]!,
              Math.min(7, references[b]!.length),
            ),
          ),
        ) / spreads[a]!;
      const distBA =
        vecMedian(
          references[b]!.map((x) =>
            kNearestMeanSqDist(
              x,
              references[a]!,
              Math.min(7, references[a]!.length),
            ),
          ),
        ) / spreads[b]!;
      if (Math.min(distAB, distBA) < 1.12) {
        const idA = validDatasets[a]!.modelId;
        const idB = validDatasets[b]!.modelId;
        touchedMerged.add(idA);
        touchedMerged.add(idB);
        unionIds(idA, idB);
      }
    }
  }

  const groupMembersByRoot = new Map<string, string[]>();
  for (const d of validDatasets) {
    if (!touchedMerged.has(d.modelId)) continue;
    const root = findRoot(d.modelId);
    const list = groupMembersByRoot.get(root) ?? [];
    list.push(d.modelId);
    groupMembersByRoot.set(root, list);
  }
  for (const [gid, members] of groupMembersByRoot.entries()) {
    if (members.length < 2) continue;
    mergedGroups.push({
      id: gid,
      members,
      label: `${members.join(" / ")} (merged reference group)`,
    });
    for (const id of members) {
      modelToGroup.set(id, gid);
    }
  }

  const models: SequenceModelEntry[] = validDatasets.map((d) => ({
    modelId: d.modelId,
    displayName: d.displayName ?? d.modelId,
    family: d.family,
    familyName: d.familyName ?? d.family,
    responseCount: d.sequences.length,
    source: d.source ?? opts?.bankSource ?? "custom-enrolled",
    ...(modelToGroup.has(d.modelId)
      ? { mergedGroupId: modelToGroup.get(d.modelId) }
      : {}),
  }));

  // Fit closed-set calibration temperature tau across all responses using LOO positional centroids
  const marginSamples: number[] = [];
  for (let mIdx = 0; mIdx < validDatasets.length; mIdx++) {
    const modelSamples = perModelFull[mIdx]!;
    const modelHeads = perModelHead[mIdx]!;
    const posVectors = modelSamples.map((s) =>
      vecNorm(transformPositionalBlocks(s, posBlockParams)),
    );
    const dim = posVectors[0]?.length ?? 0;
    const sumPos = new Array<number>(dim).fill(0);
    for (const pv of posVectors) {
      for (let d = 0; d < dim; d++) sumPos[d] = sumPos[d]! + pv[d]!;
    }
    const maxEval = Math.min(modelSamples.length, 8);
    for (let sIdx = 0; sIdx < maxEval; sIdx++) {
      const head = modelHeads[sIdx]!;
      const hVec = transformPairBlocks(head, headParams);
      const ldaS = vecZScore(
        ldaWeights.map((row, i) => vecDot(row, hVec) + ldaBias[i]!),
      );
      const posVec = posVectors[sIdx]!;
      const looOwnCentroid =
        posVectors.length > 1
          ? vecNorm(
              sumPos.map(
                (tot, d) => (tot - posVec[d]!) / (posVectors.length - 1),
              ),
            )
          : posCentroids[mIdx]!;
      const posS = vecZScore(
        posCentroids.map((c, i) =>
          vecDot(posVec, i === mIdx ? looOwnCentroid : c),
        ),
      );
      const combined = ldaS.map((v, i) => 0.65 * v + 0.35 * posS[i]!);
      const ownScore = combined[mIdx]!;
      let bestOther = Number.NEGATIVE_INFINITY;
      for (let j = 0; j < combined.length; j++) {
        if (j !== mIdx && combined[j]! > bestOther) bestOther = combined[j]!;
      }
      if (Number.isFinite(bestOther)) {
        marginSamples.push(Math.max(0.1, ownScore - bestOther));
      }
    }
  }
  const medMargin = Math.max(0.25, vecMedian(marginSamples));
  const tau =
    Math.round(Math.min(6, Math.max(1.2, 2.2 / medMargin)) * 1000) / 1000;

  const builtAt = new Date().toISOString();
  const bankSource = opts?.bankSource ?? "custom-enrolled";
  const version = opts?.version ?? "1.0.0";
  const bindingPayload = JSON.stringify({
    bankSource,
    version,
    models: models.map((m) => [m.modelId, m.responseCount]),
  });
  const sha = createHash("sha256").update(bindingPayload).digest("hex");

  return {
    schema: "llmcheck-seq-bank-v1",
    bankSource,
    version,
    builtAt,
    sha256: sha,
    models,
    mergedGroups,
    fullParams,
    headParams,
    ldaWeights,
    ldaBias,
    references,
    hellingerBank: {
      mean: fullParams[0].mean,
      scale: fullParams[0].scale,
      nuisanceBasis: hNuisance,
      centroids: hCentroids,
    },
    orderedBank: {
      mean: fullParams[1].mean,
      scale: fullParams[1].scale,
      nuisanceBasis: oNuisance,
      centroids: oCentroids,
    },
    positionalBank: {
      blockParams: posBlockParams,
      centroids: posCentroids,
    },
    supplementalBank: {
      hellingerMean: fullParams[0].mean,
      hellingerScale: fullParams[0].scale,
      hellingerCentroids: suppHCentroids,
      orderedMean: fullParams[1].mean,
      orderedScale: fullParams[1].scale,
      orderedCentroids: suppOCentroids,
    },
    rerankProfiles,
    blend: { frequency: 0.65, positional: 0.35 },
    calibration: {
      tau,
      bindingSha256: sha,
    },
  };
}

let cachedStarterBank: SequenceDetectorBank | null = null;

/**
 * Lazy-built compact starter bank (9 canonical model archetypes, clearly marked
 * `bankSource: "builtin-starter"` so ADR-04 honesty never over-claims verification
 * until a real synced open-source bank or user-enrolled official bank is loaded).
 */
export function getBuiltinStarterBank(): SequenceDetectorBank {
  if (cachedStarterBank) return cachedStarterBank;
  const datasets: EnrolledModelDataset[] = STARTER_ARCHETYPES.map(
    (arch, idx) => ({
      modelId: arch.modelId,
      displayName: arch.displayName,
      family: arch.family,
      familyName: arch.familyName,
      source: "builtin-starter",
      sequences: Array.from({ length: 12 }, (_, r) =>
        generateArchetypeSequence(
          arch.modelId,
          r < 6 ? 128 : 220 + (r % 3) * 14,
          0x5e000000 + idx * 1009 + r * 37,
        ),
      ),
    }),
  );
  cachedStarterBank = trainSequenceDetectorBank(datasets, {
    bankSource: "builtin-starter",
    version: "starter-1.0.0",
    nuisanceComponents: 2,
  });
  return cachedStarterBank;
}

/**
 * Normalizes a model identifier for bank membership matching without crossing model tiers.
 */
export function resolveBankModelEntry(
  bank: SequenceDetectorBank,
  claimedModel: string | undefined,
): SequenceModelEntry | undefined {
  if (!claimedModel) return undefined;
  const lower = claimedModel
    .toLowerCase()
    .trim()
    .replace(/^[^/]+\//, "");
  if (!lower) return undefined;
  const direct = bank.models.find((m) => m.modelId.toLowerCase() === lower);
  if (direct) return direct;
  const norm = lower.replace(/(\d)\.(\d)/g, "$1-$2");
  const normMatch = bank.models.find(
    (m) => m.modelId.toLowerCase().replace(/(\d)\.(\d)/g, "$1-$2") === norm,
  );
  if (normMatch) return normMatch;

  return matchTierSafePrefix(lower, bank.models, (m) => [m.modelId]);
}

export function getSequenceBankDimension(): number {
  return SEQ_DIMENSION;
}

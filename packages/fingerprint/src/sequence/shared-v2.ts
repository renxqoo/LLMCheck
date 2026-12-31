/**
 * Exact pure-TypeScript runtime for `Ikaleio/dubias` (`lmfpd-data`) `shared-detector-v2`
 * binary reference banks (MIT License).
 *
 * Supports:
 * - Zero-dependency binary codec (`decodeSharedDetectorV2` / `encodeSharedDetectorV2`)
 * - Full multi-view ranking: head-128 LDA + full 7-NN + nuisance-projected Hellinger +
 *   environment-template OrderedBlocks + 4-block Positional head
 * - Exact Top-4 cross-answer shortlist reranker v1/v2 (`ShortlistRerankerV2`)
 * - Bound `shared-confidence-v2` temperature-scaled closed-set softmax probabilities
 * - Cross-provider model ID aliasing (`claude-opus-5-6` <-> `claude-opus-5.6`, etc.)
 */
import type {
  AbilityQuickCheckSummary,
  SequenceAnalyzeInput,
  SequenceDetectorAnalysis,
} from "@llmcheck/spec";
import { matchTierSafePrefix, normalizeModelSlug } from "../model-identity.ts";
import { round4 } from "../stats.ts";
import {
  analyzeSequenceWithAdapter,
  type SequenceEngineAdapter,
} from "./analyze.ts";
import {
  POSITIONAL_WEIGHTS,
  columnMean,
  countSequenceNumbers,
  hellingerFeature,
  kNearestMeanSqDist,
  orderedBlockFeature,
  positionKernelFeature,
  sequenceDynamicsFeature,
  subtractBasis,
  vecDot,
  vecMedian,
  vecNorm,
  vecZScore,
} from "./features.ts";
import { ShortlistRerankerV2 } from "./rerank-kernel.ts";

export { normalizeModelSlug as normalizeModelSlugForBank };

type Vector = number[];
type Matrix = Vector[];
type Preprocessing = Array<{ mean: Vector; scale: Vector }>;
type FeatureBankV2 = {
  feature_mean: Vector;
  feature_scale: Vector;
  nuisance_basis: Matrix;
  centroids: Matrix;
};

export interface SharedDetectorV2PositionalHead {
  params: Preprocessing;
  weights: Matrix;
  bias: Vector;
}

export interface SharedDetectorV2Artifact {
  schema: "shared-detector-v2";
  source_run: string;
  base_sha256: string;
  source_reference_sha256: string;
  bank_built_at: string;
  model_ids: string[];
  response_counts: number[];
  rerank?: Matrix;
  rerank_version?: 1 | 2;
  calibration_sha256?: string | null;
  calibration?: null | {
    schema: "shared-confidence-v2";
    method: "ranking-temperature";
    tau: number;
    rerank_tau?: number;
    transition_tau?: number;
    binding: {
      base_sha256: string;
      reference_sha256: string;
      model_ids: string[];
    };
    calibration_run: string;
  };
  ranker: {
    head_params: Preprocessing;
    full_params: Preprocessing;
    lda_weights: Matrix;
    lda_bias: Vector;
    references: Matrix[];
    bank: {
      hellinger: FeatureBankV2;
      ordered_blocks: FeatureBankV2 & { environment_centroids: Matrix[] };
    };
    blend: { frequency: number; positional: number };
    positional: SharedDetectorV2PositionalHead;
  };
}

export interface SharedV2ModelMeta {
  readonly id: string;
  readonly display_name: string;
  readonly family: string;
  readonly family_name: string;
  readonly response_count: number;
}

export interface SharedV2BundleManifest {
  readonly schema: "lmfpd-data-v1";
  readonly detector_schema: "shared-detector-v2";
  readonly built_at: string;
  readonly models: readonly SharedV2ModelMeta[];
  readonly files?: Record<
    string,
    { parts: string[]; bytes: number; sha256: string }
  >;
}

export interface LoadedSharedDetectorV2 {
  readonly kind: "shared-detector-v2";
  readonly bundle: SharedV2BundleManifest;
  readonly artifact: SharedDetectorV2Artifact;
  readonly sha256: string;
  readonly version: string;
}

const blocks = (n: readonly number[]): Matrix => [
  hellingerFeature(countSequenceNumbers(n)),
  orderedBlockFeature(n),
];

function safeScaleDiv(delta: number, scale: number): number {
  const denom =
    Number.isFinite(scale) && Math.abs(scale) >= 1e-12
      ? scale
      : scale < 0
        ? -1e-12
        : 1e-12;
  return delta / denom;
}

const transform = (b: Matrix, p: Preprocessing): Vector =>
  b.flatMap((v, j) => {
    const pj = p[j]!;
    const weight = Math.sqrt(j === 0 ? 0.75 : 0.25);
    return vecNorm(
      v.map((x, i) => safeScaleDiv(x - pj.mean[i]!, pj.scale[i]!)),
    ).map((x) => x * weight);
  });

const centered = (v: readonly number[], p: FeatureBankV2) =>
  v.map((x, i) => safeScaleDiv(x - p.feature_mean[i]!, p.feature_scale[i]!));

const referenceNormsCache = new WeakMap<Matrix, Vector>();
const rerankerCache = new WeakMap<
  SharedDetectorV2Artifact,
  ShortlistRerankerV2
>();

function nearestK7(x: readonly number[], references: Matrix): number {
  let norms = referenceNormsCache.get(references);
  if (!norms) {
    norms = references.map((r) => vecDot(r, r));
    referenceNormsCache.set(references, norms);
  }
  return kNearestMeanSqDist(x, references, 7, norms);
}

function baselineV2(
  b: Matrix,
  bank: SharedDetectorV2Artifact["ranker"]["bank"],
): Vector {
  const h = bank.hellinger;
  const o = bank.ordered_blocks;
  const hUnit = vecNorm(subtractBasis(centered(b[0]!, h), h.nuisance_basis));
  const marginal = h.centroids.map((row) => vecDot(hUnit, row));

  const oCentered = centered(b[1]!, o);
  const raw = vecNorm(oCentered);
  const projected = vecNorm(subtractBasis(oCentered, o.nuisance_basis));
  const templates = o.centroids.map((_, i) =>
    Math.max(...o.environment_centroids.map((rows) => vecDot(raw, rows[i]!))),
  );
  const nuisance = o.centroids.map((row) => vecDot(projected, row));
  const tz = vecZScore(templates);
  const nz = vecZScore(nuisance);
  const ordered = vecZScore(tz.map((v, i) => 0.5 * v + 0.5 * nz[i]!));
  const mz = vecZScore(marginal);
  return mz.map((v, i) => 0.5 * v + 0.5 * ordered[i]!);
}

function positionalDecisionV2(
  numbers: readonly number[],
  head: SharedDetectorV2PositionalHead,
): Vector {
  const parts = [
    hellingerFeature(countSequenceNumbers(numbers)),
    orderedBlockFeature(numbers),
    positionKernelFeature(numbers),
    sequenceDynamicsFeature(numbers),
  ];
  const x = parts.flatMap((block, j) => {
    const p = head.params[j]!;
    const scaled = block.map((v, i) =>
      safeScaleDiv(v - p.mean[i]!, p.scale[i]!),
    );
    let lenSq = 0;
    for (let i = 0; i < scaled.length; i++) lenSq += scaled[i]! * scaled[i]!;
    const inv =
      Math.sqrt(POSITIONAL_WEIGHTS[j]!) / Math.max(Math.sqrt(lenSq), 1e-12);
    return scaled.map((v) => v * inv);
  });
  return head.weights.map((row, k) => vecDot(row, x) + head.bias[k]!);
}

/**
 * Encodes a `SharedDetectorV2Artifact` into the byte-transposed float32 binary layout
 * compatible with `Ikaleio/dubias` `shared_detector.bin`.
 */
export function encodeSharedDetectorV2(
  artifact: SharedDetectorV2Artifact,
): Uint8Array<ArrayBuffer> {
  const values: number[] = [];
  const header = new TextEncoder().encode(
    JSON.stringify(artifact, (_, value) => {
      if (typeof value === "number" && !Number.isFinite(value)) {
        throw new Error("Detector parameters must be finite");
      }
      if (
        Array.isArray(value) &&
        value.length > 0 &&
        value.every((item) => typeof item === "number")
      ) {
        const offset = values.length;
        for (const item of value) {
          if (!Number.isFinite(Math.fround(item))) {
            throw new Error("Detector parameters do not fit in float32");
          }
          values.push(item);
        }
        return { $f32: offset, n: value.length };
      }
      return value;
    }),
  );
  const start = Math.ceil((4 + header.length) / 4) * 4;
  const output = new Uint8Array(new ArrayBuffer(start + values.length * 4));
  const view = new DataView(output.buffer);
  view.setUint32(0, header.length, true);
  output.set(header, 4);
  const f32 = new DataView(new ArrayBuffer(4));
  for (let i = 0; i < values.length; i++) {
    f32.setFloat32(0, values[i]!, true);
    for (let b = 0; b < 4; b++) {
      output[start + b * values.length + i] = f32.getUint8(b);
    }
  }
  return output;
}

/**
 * Decodes `shared_detector.bin` (u32 LE JSON header + byte-transposed float32 payload).
 */
export function decodeSharedDetectorV2(
  data: Uint8Array,
): SharedDetectorV2Artifact {
  if (data.byteLength < 8) {
    throw new Error("Truncated shared_detector.bin binary");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const headerLength = view.getUint32(0, true);
  const start = Math.ceil((4 + headerLength) / 4) * 4;
  if (
    headerLength === 0 ||
    start > data.byteLength ||
    (data.byteLength - start) % 4 !== 0
  ) {
    throw new Error("Corrupted shared_detector.bin header layout");
  }
  const count = (data.byteLength - start) / 4;
  const raw = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    for (let b = 0; b < 4; b++) {
      raw[i * 4 + b] = data[start + b * count + i]!;
    }
  }
  const little = new DataView(raw.buffer);
  const floats = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    floats[i] = little.getFloat32(i * 4, true);
  }
  const headerText = new TextDecoder().decode(
    data.subarray(4, 4 + headerLength),
  );
  return JSON.parse(headerText, (_, value) =>
    value && typeof value === "object" && "$f32" in value
      ? Array.from(floats.subarray(value.$f32, value.$f32 + value.n))
      : value,
  ) as SharedDetectorV2Artifact;
}

export function supportsSharedDetectorV2(
  bundle: SharedV2BundleManifest,
  artifact: SharedDetectorV2Artifact,
): boolean {
  return (
    artifact?.schema === "shared-detector-v2" &&
    bundle?.built_at === artifact.bank_built_at &&
    Array.isArray(bundle.models) &&
    bundle.models.length === artifact.model_ids.length &&
    bundle.models.every(
      (m, i) =>
        m.id === artifact.model_ids[i] &&
        m.response_count === artifact.response_counts[i],
    )
  );
}

export function baseRankingV2(
  numbers: readonly (readonly number[])[],
  a: SharedDetectorV2Artifact["ranker"],
): { ranking: Vector; supplemental: Vector } {
  const full = numbers.map(blocks);
  const ax = full.map((b) => transform(b, a.full_params));
  const lda = numbers.map((n) => {
    const x = transform(blocks(n.slice(0, 128)), a.head_params);
    return vecZScore(
      a.lda_weights.map((row, i) => vecDot(row, x) + a.lda_bias[i]!),
    );
  });
  const l = vecZScore(columnMean(lda));
  const near = vecZScore(
    a.references.map((ref) => vecMedian(ax.map((x) => -nearestK7(x, ref)))),
  );
  const base = vecZScore(columnMean(full.map((b) => baselineV2(b, a.bank))));
  const frequency = vecZScore(
    l.map((x, i) => 0.5 * x + 0.25 * near[i]! + 0.25 * base[i]!),
  );
  const positional = vecZScore(
    columnMean(
      numbers.map((n) => vecZScore(positionalDecisionV2(n, a.positional))),
    ),
  );
  const ranking = frequency.map(
    (x, i) => a.blend.frequency * x + a.blend.positional * positional[i]!,
  );
  if (!ranking.every(Number.isFinite)) {
    throw new Error("Non-finite ranking score computed by shared-detector-v2");
  }
  return { ranking, supplemental: base };
}

export function rankSharedNumbersV2(
  numbers: readonly (readonly number[])[],
  artifact: SharedDetectorV2Artifact,
): { ranking: Vector; supplemental: Vector; reranked: boolean } {
  const { ranking: baseScores, supplemental } = baseRankingV2(
    numbers,
    artifact.ranker,
  );
  if (
    artifact.rerank &&
    artifact.rerank.length === artifact.model_ids.length &&
    numbers.length === 3 &&
    numbers.every((n) => n.length >= 80)
  ) {
    let reranker = rerankerCache.get(artifact);
    if (!reranker) {
      reranker = new ShortlistRerankerV2(
        artifact.rerank,
        (artifact.rerank_version ?? 1) === 2,
      );
      rerankerCache.set(artifact, reranker);
    }
    const rerankedScores = reranker.adjust(baseScores, numbers);
    return { ranking: rerankedScores, supplemental, reranked: true };
  }
  return { ranking: baseScores, supplemental, reranked: false };
}

export function rankingTemperatureV2(
  artifact: SharedDetectorV2Artifact,
  reranked: boolean,
): number | undefined {
  const head = artifact.calibration;
  if (!head) return undefined;
  if (!reranked || !artifact.rerank) return head.tau;
  return artifact.rerank_version === 2 ? head.transition_tau : head.rerank_tau;
}

export function calibrateRankingV2(
  ranking: readonly number[],
  artifact: SharedDetectorV2Artifact,
  reranked: boolean,
): Vector | null {
  const head = artifact.calibration;
  const binding = head?.binding;
  const tau = rankingTemperatureV2(artifact, reranked);
  if (
    tau === undefined ||
    !head ||
    !binding ||
    head.schema !== "shared-confidence-v2" ||
    head.method !== "ranking-temperature" ||
    !Number.isFinite(tau) ||
    tau < 0.001 ||
    tau > 1000 ||
    binding.base_sha256 !== artifact.base_sha256 ||
    binding.reference_sha256 !== artifact.source_reference_sha256 ||
    binding.model_ids.length !== ranking.length ||
    ranking.length !== artifact.model_ids.length ||
    !ranking.every(Number.isFinite) ||
    !binding.model_ids.every((id, i) => id === artifact.model_ids[i])
  ) {
    return null;
  }
  const logits = ranking.map((s) => tau * s);
  const maxL = Math.max(...logits);
  const weights = logits.map((v) => Math.exp(v - maxL));
  const sum = weights.reduce((a, b) => a + b, 0);
  return weights.map((v) => v / sum);
}

export function resolveSharedV2ModelIndex(
  bundle: SharedV2BundleManifest,
  claimedModel?: string,
): number {
  if (!claimedModel?.trim()) return -1;
  const rawLower = claimedModel.trim().toLowerCase();
  const exactIdx = bundle.models.findIndex(
    (m) => m.id.toLowerCase() === rawLower,
  );
  if (exactIdx >= 0) return exactIdx;

  const normClaim = normalizeModelSlug(claimedModel);
  const normExact = bundle.models.findIndex(
    (m) => normalizeModelSlug(m.id) === normClaim,
  );
  if (normExact >= 0) return normExact;

  const indexed = bundle.models.map((m, idx) => ({ id: m.id, idx }));
  const prefixHit = matchTierSafePrefix(
    claimedModel,
    indexed,
    (entry) => [entry.id],
    {
      normalize: normalizeModelSlug,
      minPrefixLength: 4,
      allowDotDelimiter: true,
    },
  );
  return prefixHit ? prefixHit.idx : -1;
}

function scoresToRelativeSimilarity(scores: readonly number[]): number[] {
  const maxS = Math.max(...scores);
  const exps = scores.map((s) => Math.exp(Math.max(-20, (s - maxS) * 1.15)));
  const topE = Math.max(...exps, 1e-12);
  return exps.map((e) => round4(e / topE));
}

function createV2EngineAdapter(
  loaded: LoadedSharedDetectorV2,
): SequenceEngineAdapter {
  const { bundle, artifact } = loaded;
  const catalog = bundle.models.map((m) => ({
    modelId: m.id,
    displayName: m.display_name,
    family: m.family,
    familyName: m.family_name,
  }));

  return {
    bankSource: "synced-open",
    bankVersion: loaded.version,
    models: catalog,
    primaryLimit: 10,
    supplementalLimit: 10,
    notModelConfidence: 0.92,
    notModelFollowupReasons: [],
    resolveClaimedIndex(claimedModel?: string): number {
      return resolveSharedV2ModelIndex(bundle, claimedModel);
    },
    hasRerank(): boolean {
      return Boolean(artifact.rerank && artifact.rerank.length > 0);
    },
    score(acceptedPrimary) {
      const { ranking, supplemental, reranked } = rankSharedNumbersV2(
        acceptedPrimary,
        artifact,
      );
      const probabilities =
        acceptedPrimary.length === 3
          ? calibrateRankingV2(ranking, artifact, reranked)
          : null;
      return {
        primaryScores: ranking,
        supplementalScores: supplemental,
        probabilities,
        reranked,
      };
    },
    toPrimarySimilarities(scores) {
      return scoresToRelativeSimilarity(scores);
    },
    toSupplementalSimilarities(scores) {
      return scoresToRelativeSimilarity(scores);
    },
    formatNotModelEvidence(shape) {
      return `Anti-spoof sequence-shape gate REJECTED output (autocorr=${shape.autocorrelation}, smallStep=${shape.smallStepShare}, nearbyPair=${shape.nearbyPairShare}) — resembles PRNG, sorted list, or code/tool generation rather than an LLM.`;
    },
    formatSummaryEvidence(ctx) {
      return [
        `[shared-detector-v2 · ${bundle.models.length} real models · built ${bundle.built_at.slice(0, 10)}${ctx.reranked ? " · Top-4 rerank v2" : ""}] Primary Top-1: ${ctx.top1.modelId} (score=${ctx.top1.score}${ctx.top1.probability != null ? `, closed-set p=${(ctx.top1.probability * 100).toFixed(1)}%` : ""}), margin=${ctx.topMargin ?? "n/a"}, baseline Top-1: ${ctx.suppTop1?.modelId ?? "n/a"}`,
        `Sequence shape passed LLM check (autocorr=${ctx.shape.autocorrelation}, smallStep=${ctx.shape.smallStepShare}, nearby=${ctx.shape.nearbyPairShare}, used=${ctx.usedOutputs}/${ctx.input.outputs.length})`,
      ];
    },
    formatOutOfBankEvidence(input) {
      return `Claimed model "${input.claimedModel}" is not enrolled in synced shared-detector-v2 bank (${bundle.models.length} models); refusing false substitution claim. Run \`detector.enroll\` to add it.`;
    },
    decideVerdict(ctx) {
      const claimedMeta =
        ctx.claimedIndex >= 0 ? bundle.models[ctx.claimedIndex] : undefined;
      const extraEvidence: string[] = [];
      let verdict: SequenceDetectorAnalysis["verdict"];
      let confidence: number;

      if (claimedMeta) {
        const claimedRank = ctx.primaryOrder.indexOf(ctx.claimedIndex);
        const claimedScore = ctx.primaryScores[ctx.claimedIndex]!;
        const claimedProb = ctx.probabilities
          ? ctx.probabilities[ctx.claimedIndex]!
          : null;
        const scoreGap = round4(ctx.top1.score - claimedScore);
        const sameModel = ctx.primaryOrder[0] === ctx.claimedIndex;
        const sameFamily = ctx.top1.family === claimedMeta.family;
        const dualAgree = ctx.suppTop1?.modelId === ctx.top1.modelId;

        if (sameModel) {
          verdict =
            ctx.isCompleteTriple &&
            ((ctx.top1.probability ?? 0) >= 0.55 ||
              (ctx.topMargin ?? 0) >= 0.45)
              ? "verified_genuine"
              : "likely_genuine";
          confidence = round4(
            ctx.top1.probability != null
              ? Math.max(0.65, Math.min(0.98, ctx.top1.probability))
              : Math.min(
                  0.92,
                  0.58 +
                    (ctx.usedOutputs >= 2 ? 0.14 : 0.05) +
                    Math.min(0.18, Math.max(0, (ctx.topMargin ?? 0) * 0.14)),
                ),
          );
          extraEvidence.push(
            `Claimed model "${ctx.input.claimedModel}" (matched "${claimedMeta.id}") ranked #1 across ${bundle.models.length} real reference models.`,
          );
        } else if (
          (ctx.isCompleteTriple &&
            claimedRank >= 3 &&
            scoreGap >= 0.9 &&
            (claimedProb === null || claimedProb < 0.08)) ||
          (ctx.usedOutputs >= 2 && scoreGap >= 1.5 && !sameFamily && dualAgree)
        ) {
          verdict = "confirmed_tampered_or_substituted";
          confidence = round4(
            Math.min(0.95, 0.62 + Math.min(0.32, scoreGap * 0.16)),
          );
          extraEvidence.push(
            `Claimed model "${claimedMeta.id}" ranked #${claimedRank + 1}/${bundle.models.length} (score=${round4(claimedScore)}, gap=${scoreGap}${claimedProb != null ? `, p=${(claimedProb * 100).toFixed(1)}%` : ""}) while real bank selected "${ctx.top1.modelId}"${sameFamily ? " (same family)" : " (different family)"}.`,
          );
        } else {
          verdict = "suspicious";
          confidence = round4(
            Math.min(0.8, 0.5 + Math.min(0.24, scoreGap * 0.1)),
          );
          extraEvidence.push(
            `Claimed model "${claimedMeta.id}" ranked #${claimedRank + 1} behind "${ctx.top1.modelId}" (gap=${scoreGap}${claimedProb != null ? `, p=${(claimedProb * 100).toFixed(1)}%` : ""}); ${ctx.followupRecommended ? "run precision 3-round mode for calibrated rerank." : "cross-check with L1/L2 layers."}`,
          );
        }
      } else {
        verdict =
          ctx.isCompleteTriple && (ctx.top1.probability ?? 0) >= 0.55
            ? "verified_genuine"
            : (ctx.topMargin ?? 0) >= 0.5 && ctx.usedOutputs >= 2
              ? "likely_genuine"
              : "inconclusive";
        confidence = round4(
          ctx.top1.probability != null
            ? Math.max(0.55, Math.min(0.96, ctx.top1.probability))
            : Math.min(
                0.88,
                0.48 +
                  Math.min(0.26, (ctx.topMargin ?? 0) * 0.18) +
                  (ctx.usedOutputs === 3 ? 0.12 : 0),
              ),
        );
      }

      return {
        verdict,
        confidence,
        effectiveBankSource: "synced-open",
        coverageStatus: "shared-reference",
        extraEvidence,
      };
    },
  };
}

export function analyzeSharedDetectorV2Outputs(
  input: SequenceAnalyzeInput,
  loaded: LoadedSharedDetectorV2,
  extras?: { abilityQuickCheck?: AbilityQuickCheckSummary },
): SequenceDetectorAnalysis {
  return analyzeSequenceWithAdapter(
    input,
    createV2EngineAdapter(loaded),
    extras,
  );
}

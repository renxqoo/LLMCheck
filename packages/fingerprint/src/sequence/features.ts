import type { SequenceShapeMetrics } from "@llmcheck/spec";
import { round4 } from "../stats.ts";

export const SEQ_VALUE_MIN = 1;
export const SEQ_VALUE_MAX = 355;
export const SEQ_DIMENSION = SEQ_VALUE_MAX - SEQ_VALUE_MIN + 1; // 355
export const SEQ_ALPHA = 0.5;
export const POSITIONAL_WEIGHTS = [0.6, 0.15, 0.125, 0.125] as const;

const KERNEL_CENTERS = Array.from({ length: 24 }, (_, i) => 1 + (i * 354) / 23);
const DYNAMICS_LAGS = [1, 2, 3, 5, 8, 13, 21, 34] as const;

const SEQUENCE_SHAPE_LIMITS = {
  autocorrelation: -0.23,
  smallStepShare: 0.05,
  nearbyPairShare: 0.07,
  rerankNearbyShare: 0.08,
} as const;

export function vecDot(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i]! * b[i]!;
  return sum;
}

export function vecMean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i]!;
  return sum / values.length;
}

export function vecMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function vecNorm(values: readonly number[]): number[] {
  const n = Math.max(Math.sqrt(vecDot(values, values)), 1e-12);
  return values.map((x) => x / n);
}

export function vecZScore(values: readonly number[]): number[] {
  if (values.length === 0) return [];
  const m = vecMean(values);
  let varSum = 0;
  for (let i = 0; i < values.length; i++) {
    const d = values[i]! - m;
    varSum += d * d;
  }
  const sd = Math.max(Math.sqrt(varSum / values.length), 1e-12);
  return values.map((x) => (x - m) / sd);
}

export function columnMean(rows: readonly (readonly number[])[]): number[] {
  if (rows.length === 0) return [];
  const cols = rows[0]!.length;
  const out = new Array<number>(cols).fill(0);
  for (const row of rows) {
    for (let j = 0; j < cols; j++) out[j] = out[j]! + row[j]!;
  }
  for (let j = 0; j < cols; j++) out[j] = out[j]! / rows.length;
  return out;
}

export function subtractBasis(
  vector: readonly number[],
  basis: readonly (readonly number[])[] | undefined,
): number[] {
  const out = vector.slice();
  if (!basis || basis.length === 0) return out;
  for (const b of basis) {
    const coeff = vecDot(out, b);
    for (let i = 0; i < out.length; i++) {
      out[i] = out[i]! - coeff * (b[i] ?? 0);
    }
  }
  return out;
}

export function standardizeVector(
  vector: readonly number[],
  mean: readonly number[],
  scale: readonly number[],
): number[] {
  const out = new Array<number>(vector.length);
  for (let i = 0; i < vector.length; i++) {
    const s = Math.max(scale[i] ?? 1, 1e-12);
    out[i] = (vector[i]! - (mean[i] ?? 0)) / s;
  }
  return out;
}

/**
 * Mean squared Euclidean distance from query vector `x` to its `k` nearest
 * reference vectors. Accepts optional precomputed `refNorms` (r·r) for hot paths.
 */
export function kNearestMeanSqDist(
  x: readonly number[],
  refs: readonly (readonly number[])[],
  k = 7,
  refNorms?: readonly number[],
): number {
  if (refs.length === 0) return 10;
  const xx = vecDot(x, x);
  const dists = refs.map((r, i) =>
    Math.max(
      0,
      xx + (refNorms ? refNorms[i]! : vecDot(r, r)) - 2 * vecDot(x, r),
    ),
  );
  dists.sort((a, b) => a - b);
  const take = Math.min(k, dists.length);
  let sum = 0;
  for (let i = 0; i < take; i++) sum += dists[i]!;
  return sum / take;
}

/**
 * Extracts the longest contiguous run of integers in [1, 355] uninterrupted by letters,
 * matching lm-detector / ModelTrace parser semantics.
 */
export function parseSequenceNumbers(text: string): {
  numbers: number[];
  rawOutOfRangeCount: number;
} {
  const runs: number[][] = [];
  let current: number[] = [];
  let prevEnd = 0;
  let outOfRange = 0;

  for (const match of text.matchAll(/-?\d+/g)) {
    const idx = match.index ?? 0;
    const sep = text.slice(prevEnd, idx);
    const val = Number(match[0]);
    if (current.length > 0 && /\p{L}/u.test(sep)) {
      runs.push(current);
      current = [];
    }
    if (Number.isInteger(val) && val >= SEQ_VALUE_MIN && val <= SEQ_VALUE_MAX) {
      current.push(val);
    } else {
      outOfRange += 1;
    }
    prevEnd = idx + match[0].length;
  }
  if (current.length > 0) runs.push(current);

  let best: number[] = [];
  for (const run of runs) {
    if (run.length > best.length) best = run;
  }
  return { numbers: best, rawOutOfRangeCount: outOfRange };
}

export function countSequenceNumbers(numbers: readonly number[]): number[] {
  const counts = new Array<number>(SEQ_DIMENSION).fill(0);
  for (const n of numbers) {
    if (n >= SEQ_VALUE_MIN && n <= SEQ_VALUE_MAX) {
      counts[n - SEQ_VALUE_MIN] = counts[n - SEQ_VALUE_MIN]! + 1;
    }
  }
  return counts;
}

/**
 * Block 1: 355-D Hellinger-transformed marginal integer frequency vector.
 */
export function hellingerFeature(counts: readonly number[]): number[] {
  let sum = 0;
  for (let i = 0; i < counts.length; i++) sum += counts[i]!;
  const denom = sum + SEQ_ALPHA * SEQ_DIMENSION;
  return counts.map((c) => Math.sqrt((c + SEQ_ALPHA) / denom));
}

function splitIntoFour(values: readonly number[]): number[][] {
  const base = Math.floor(values.length / 4);
  const rem = values.length % 4;
  const chunks: number[][] = [];
  let start = 0;
  for (let i = 0; i < 4; i++) {
    const size = base + (i < rem ? 1 : 0);
    chunks.push(values.slice(start, start + size));
    start += size;
  }
  return chunks;
}

/**
 * Block 2: 74-D Ordered-Block feature (4 quartile chunks x 16 value bins + 10 last-digit bins).
 */
export function orderedBlockFeature(numbers: readonly number[]): number[] {
  const pieces: number[] = [];
  for (const chunk of splitIntoFour(numbers)) {
    const bins = new Array<number>(16).fill(0.5);
    for (const value of chunk) {
      const idx = Math.min(15, Math.floor(((value - 1) / 355) * 16));
      bins[idx] = bins[idx]! + 1;
    }
    const total = bins.reduce((s, v) => s + v, 0);
    for (const v of bins) pieces.push(Math.sqrt(v / total));
  }
  const lastDigits = new Array<number>(10).fill(0.5);
  for (const value of numbers) {
    lastDigits[value % 10] = lastDigits[value % 10]! + 1;
  }
  const lastTotal = lastDigits.reduce((s, v) => s + v, 0);
  for (const v of lastDigits) pieces.push(Math.sqrt(v / lastTotal));
  return pieces;
}

/**
 * Block 3: 102-D Legendre orthogonal polynomial position kernel
 * (24 Gaussian RBF value centers + 10 last-digit indicators x 3 Legendre orders).
 */
export function positionKernelFeature(numbers: readonly number[]): number[] {
  const n = Math.max(1, numbers.length);
  const out = new Array<number>(34 * 3).fill(0);
  for (let pos = 0; pos < numbers.length; pos++) {
    const value = numbers[pos]!;
    const t = ((pos + 0.5) * 2) / n - 1;
    const basis0 = t;
    const basis1 = 0.5 * (3 * t * t - 1);
    const basis2 = 0.5 * (5 * t * t * t - 3 * t);

    for (let k = 0; k < 24; k++) {
      const diff = (value - KERNEL_CENTERS[k]!) / 20;
      const w = Math.exp(-0.5 * diff * diff) / n;
      const base = k * 3;
      out[base] = out[base]! + w * basis0;
      out[base + 1] = out[base + 1]! + w * basis1;
      out[base + 2] = out[base + 2]! + w * basis2;
    }
    const digitIdx = 24 + (value % 10);
    const base = digitIdx * 3;
    out[base] = out[base]! + basis0 / n;
    out[base + 1] = out[base + 1]! + basis1 / n;
    out[base + 2] = out[base + 2]! + basis2 / n;
  }
  return out;
}

function centeredTransitions(
  symbols: readonly number[],
  bins: number,
): number[] {
  const joint = new Array<number>(bins * bins).fill(0.5);
  const total = Math.max(1, symbols.length - 1) + 0.5 * bins * bins;
  for (let i = 1; i < symbols.length; i++) {
    const idx = symbols[i - 1]! * bins + symbols[i]!;
    joint[idx] = joint[idx]! + 1;
  }
  for (let i = 0; i < joint.length; i++) joint[i] = joint[i]! / total;

  const rows = new Array<number>(bins).fill(0);
  const cols = new Array<number>(bins).fill(0);
  for (let a = 0; a < bins; a++) {
    for (let b = 0; b < bins; b++) {
      const val = joint[a * bins + b]!;
      rows[a] = rows[a]! + val;
      cols[b] = cols[b]! + val;
    }
  }
  return joint.map((v, i) => v - rows[Math.floor(i / bins)]! * cols[i % bins]!);
}

/**
 * Block 4: 220-D sequence dynamics (multi-lag autocorrelation/steps + centered 8x8 bucket
 * transition matrix + centered 10x10 last-digit transition matrix + sign/jump + diversity).
 */
export function sequenceDynamicsFeature(numbers: readonly number[]): number[] {
  const n = numbers.length;
  if (n < 36) {
    return new Array<number>(48 + 64 + 100 + 5 + 3).fill(0);
  }
  const m = vecMean(numbers);
  let varSum = 0;
  for (let i = 0; i < n; i++) {
    const d = numbers[i]! - m;
    varSum += d * d;
  }
  const sd = Math.max(Math.sqrt(varSum / n), 1);
  const s = numbers.map((v) => (v - m) / sd);
  const out: number[] = [];

  for (const lag of DYNAMICS_LAGS) {
    const count = n - lag;
    let prodSum = 0;
    let absSum = 0;
    let posHits = 0;
    let zeroHits = 0;
    let small5 = 0;
    let small20 = 0;
    for (let i = 0; i < count; i++) {
      const diff = numbers[i + lag]! - numbers[i]!;
      const absDiff = Math.abs(diff);
      prodSum += s[i + lag]! * s[i]!;
      absSum += absDiff;
      if (diff > 0) posHits += 1;
      else if (diff === 0) zeroHits += 1;
      if (absDiff <= 5) small5 += 1;
      if (absDiff <= 20) small20 += 1;
    }
    out.push(
      prodSum / count,
      absSum / count / 355,
      posHits / count,
      zeroHits / count,
      small5 / count,
      small20 / count,
    );
  }

  out.push(
    ...centeredTransitions(
      numbers.map((v) => Math.min(7, Math.floor(((v - 1) * 8) / 355))),
      8,
    ),
  );
  out.push(
    ...centeredTransitions(
      numbers.map((v) => v % 10),
      10,
    ),
  );

  const diffs = new Array<number>(n - 1);
  const zSteps = new Array<number>(n - 1);
  for (let i = 0; i < n - 1; i++) {
    diffs[i] = numbers[i + 1]! - numbers[i]!;
    zSteps[i] = Math.abs(s[i + 1]! - s[i]!);
  }

  let sameSign = 0;
  let sameDiff = 0;
  for (let i = 0; i < n - 2; i++) {
    if (Math.sign(diffs[i + 1]!) === Math.sign(diffs[i]!)) sameSign += 1;
    if (diffs[i + 1]! === diffs[i]!) sameDiff += 1;
  }
  let sameDigit = 0;
  let jump1 = 0;
  let jump2 = 0;
  for (let i = 0; i < n - 1; i++) {
    if (numbers[i]! % 10 === numbers[i + 1]! % 10) sameDigit += 1;
    if (zSteps[i]! > 1) jump1 += 1;
    if (zSteps[i]! > 2) jump2 += 1;
  }
  out.push(
    sameSign / (n - 2),
    sameDiff / (n - 2),
    sameDigit / (n - 1),
    jump1 / (n - 1),
    jump2 / (n - 1),
  );

  const buckets16 = numbers.map((v) =>
    Math.min(15, Math.floor(((v - 1) * 16) / 355)),
  );
  for (const width of [4, 8, 16]) {
    let sum = 0;
    const windows = n - width + 1;
    for (let i = 0; i < windows; i++) {
      const uniq = new Set<number>();
      for (let j = 0; j < width; j++) uniq.add(buckets16[i + j]!);
      sum += uniq.size / width;
    }
    out.push(sum / windows);
  }
  return out;
}

export function extractFourBlockFeatures(
  numbers: readonly number[],
): [number[], number[], number[], number[]] {
  return [
    hellingerFeature(countSequenceNumbers(numbers)),
    orderedBlockFeature(numbers),
    positionKernelFeature(numbers),
    sequenceDynamicsFeature(numbers),
  ];
}

function nearbyPairShare(numbers: readonly number[]): number {
  let close = 0;
  let pairs = 0;
  for (let lag = 1; lag <= 3; lag++) {
    for (let i = lag; i < numbers.length; i++) {
      if (Math.abs(numbers[i]! - numbers[i - lag]!) <= 20) close += 1;
      pairs += 1;
    }
  }
  return pairs > 0 ? close / pairs : 1;
}

/**
 * Anti-spoof sequence-shape gate (matching lm-detector):
 * Real LLMs systematically avoid close consecutive values (strong negative lag-1
 * autocorrelation and depleted small-step / lag 1..3 nearby pairs). Uniform PRNGs,
 * sorted arrays, and arithmetic scripts fail this gate and are rejected as `not_model`.
 */
export function evaluateSequenceShape(
  sequences: readonly (readonly number[])[],
  hasRerank = false,
): SequenceShapeMetrics {
  if (sequences.length === 0) {
    return {
      autocorrelation: 1,
      smallStepShare: 1,
      nearbyPairShare: 1,
      modelLike: false,
    };
  }
  const shapes = sequences.map((seq) => {
    const m = vecMean(seq);
    let varSum = 0;
    for (const v of seq) varSum += (v - m) * (v - m);
    const variance = varSum / seq.length;
    let covSum = 0;
    let smallSteps = 0;
    const stepCount = Math.max(1, seq.length - 1);
    for (let i = 0; i < seq.length - 1; i++) {
      covSum += (seq[i + 1]! - m) * (seq[i]! - m);
      if (Math.abs(seq[i + 1]! - seq[i]!) <= 20) smallSteps += 1;
    }
    return {
      autocorrelation: variance > 1e-9 ? covSum / stepCount / variance : 1,
      smallStepShare: smallSteps / stepCount,
      nearby: nearbyPairShare(seq),
    };
  });

  const autocorrelation = vecMedian(shapes.map((s) => s.autocorrelation));
  const smallStepShare = vecMedian(shapes.map((s) => s.smallStepShare));
  const nearby = vecMedian(shapes.map((s) => s.nearby));
  const nearbyLimit = hasRerank
    ? SEQUENCE_SHAPE_LIMITS.rerankNearbyShare
    : SEQUENCE_SHAPE_LIMITS.nearbyPairShare;

  const modelLike =
    autocorrelation <= SEQUENCE_SHAPE_LIMITS.autocorrelation ||
    smallStepShare <= SEQUENCE_SHAPE_LIMITS.smallStepShare ||
    nearby <= nearbyLimit;

  return {
    autocorrelation: round4(autocorrelation),
    smallStepShare: round4(smallStepShare),
    nearbyPairShare: round4(nearby),
    modelLike,
  };
}

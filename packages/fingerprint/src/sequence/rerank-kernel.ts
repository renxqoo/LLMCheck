/**
 * Centered linear+RBF Gram matrix Cholesky ridge solver and Top-4 shortlist
 * reranker (`ShortlistRerankerV2`) ported from `Ikaleio/dubias` (MIT License).
 */
import { vecDot } from "./features.ts";
import {
  describeGroup,
  unpackReferenceGroups,
  type Descriptor,
} from "./rerank-descriptors.ts";

interface FittedBlock {
  center: Float64Array;
  scale: Float64Array;
  pooled: Float64Array[];
  weight: number;
  radial: boolean;
}

function poolBlock(b: FittedBlock, values: readonly number[]): Float64Array {
  const width = b.center.length;
  const rows = Math.trunc(values.length / width);
  const out = new Float64Array(width);
  const tmp = new Float64Array(width);
  for (let i = 0; i < rows; i++) {
    const base = i * width;
    let lenSq = 0;
    for (let j = 0; j < width; j++) {
      const v = (values[base + j]! - b.center[j]!) * b.scale[j]!;
      tmp[j] = v;
      lenSq += v * v;
    }
    const factor = 1 / (Math.max(Math.sqrt(lenSq), 1e-12) * rows);
    for (let j = 0; j < width; j++) {
      out[j] = out[j]! + tmp[j]! * factor;
    }
  }
  return out;
}

function dotF64(a: Float64Array, b: Float64Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

function fitBlock(
  refs: readonly Descriptor[],
  index: number,
  weights: readonly number[],
): FittedBlock {
  const rows = index === 16 ? 1 : 3;
  const width = Math.trunc(refs[0]![index]!.length / rows);
  const center = new Float64Array(width);
  const scale = new Float64Array(width);
  let mass = 0;
  for (let i = 0; i < refs.length; i++) {
    const w = weights[i]!;
    mass += w;
    const arr = refs[i]![index]!;
    for (let k = 0; k < rows; k++) {
      const base = k * width;
      for (let j = 0; j < width; j++) {
        center[j] = center[j]! + w * arr[base + j]!;
      }
    }
  }
  mass *= rows;
  for (let j = 0; j < width; j++) center[j] = center[j]! / mass;

  for (let i = 0; i < refs.length; i++) {
    const w = weights[i]!;
    const arr = refs[i]![index]!;
    for (let k = 0; k < rows; k++) {
      const base = k * width;
      for (let j = 0; j < width; j++) {
        const d = arr[base + j]! - center[j]!;
        scale[j] = scale[j]! + w * d * d;
      }
    }
  }
  for (let j = 0; j < width; j++) {
    const sd = Math.sqrt(scale[j]! / mass);
    scale[j] = sd >= 1e-10 ? 1 / sd : 1;
  }

  const block: FittedBlock = {
    center,
    scale,
    pooled: new Array(refs.length),
    weight: 0,
    radial: false,
  };
  for (let i = 0; i < refs.length; i++) {
    block.pooled[i] = poolBlock(block, refs[i]![index]!);
  }
  return block;
}

function kernelValue(
  linear: number,
  local: number,
  left: number,
  right: number,
): number {
  return (
    0.75 * linear + 0.25 * Math.exp(-Math.max(0, left + right - 2 * local))
  );
}

interface ShortlistFit {
  ids: number[];
  counts: number[];
  blocks: FittedBlock[];
  weights: number[];
  roots: number[];
  centers: number[];
  norms: number[];
  grand: number;
  lower: Float64Array[] | null;
}

const HEAD_WEIGHTS = [0.48, 0.12, 0.1, 0.1, 0.2] as const;

function fitShortlist(
  ids: number[],
  counts: number[],
  refs: readonly Descriptor[],
  transitions: boolean,
): ShortlistFit {
  const n = refs.length;
  const weights: number[] = [];
  const roots: number[] = [];
  const normalization: number[] = [];
  for (const c of counts) {
    const w = 1 / c;
    const r = Math.sqrt(w);
    for (let k = 0; k < c; k++) {
      weights.push(w);
      roots.push(r);
      normalization.push(transitions ? w : 1);
    }
  }

  const linear = new Float64Array(n * n);
  const local = new Float64Array(n * n);
  const contextBlocks = transitions ? 10 : 7;
  const totalBlocks = 10 + contextBlocks;
  const blocks: FittedBlock[] = new Array(totalBlocks);

  for (let index = 0; index < totalBlocks; index++) {
    const block = fitBlock(refs, index, normalization);
    let target = linear;
    if (index < 5) {
      block.weight = 0.6 * HEAD_WEIGHTS[index]!;
    } else if (index >= 10 && index <= 14) {
      block.weight = 0.2;
      block.radial = true;
      target = local;
    } else {
      block.weight = 0.4 / contextBlocks;
    }
    for (let i = 0; i < n; i++) {
      const xi = block.pooled[i]!;
      const rowOff = i * n;
      for (let j = 0; j <= i; j++) {
        target[rowOff + j] =
          target[rowOff + j]! + block.weight * dotF64(xi, block.pooled[j]!);
      }
    }
    blocks[index] = block;
  }

  const matrix: Float64Array[] = new Array(n);
  const norms = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    matrix[i] = new Float64Array(n);
    norms[i] = local[i * n + i]!;
  }
  for (let i = 0; i < n; i++) {
    const rowOff = i * n;
    for (let j = 0; j <= i; j++) {
      const v = kernelValue(
        linear[rowOff + j]!,
        local[rowOff + j]!,
        norms[i]!,
        norms[j]!,
      );
      matrix[i]![j] = v;
      matrix[j]![i] = v;
    }
  }

  const classes = ids.length;
  const centers = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    const row = matrix[i]!;
    for (let j = 0; j < n; j++) s += row[j]! * weights[j]!;
    centers[i] = s / classes;
  }
  const grand = vecDot(centers, weights) / classes;

  let trace = 0;
  for (let i = 0; i < n; i++) {
    const row = matrix[i]!;
    for (let j = 0; j <= i; j++) {
      row[j] =
        (row[j]! - centers[i]! - centers[j]! + grand) * roots[i]! * roots[j]!;
    }
    trace += row[i]!;
  }

  const penalty = (0.1 * trace) / n;
  let lower: Float64Array[] | null = matrix;
  for (let i = 0; i < n; i++) {
    const row = matrix[i]!;
    row[i] = row[i]! + penalty;
    for (let j = 0; j <= i; j++) {
      let s = row[j]!;
      const rowJ = matrix[j]!;
      for (let k = 0; k < j; k++) s -= row[k]! * rowJ[k]!;
      if (i === j) {
        if (s <= 0 || !Number.isFinite(s)) {
          lower = null;
          break;
        }
        row[j] = Math.sqrt(s);
      } else {
        row[j] = s / rowJ[j]!;
      }
    }
    if (!lower) break;
  }

  return {
    ids: [...ids],
    counts,
    blocks,
    weights,
    roots,
    centers,
    norms,
    grand,
    lower,
  };
}

function predictShortlist(f: ShortlistFit, q: Descriptor): number[] {
  if (!f.lower) return new Array<number>(f.counts.length).fill(0);
  const n = f.weights.length;
  const linear = new Float64Array(n);
  const local = new Float64Array(n);
  let norm = 0;
  for (let k = 0; k < f.blocks.length; k++) {
    const b = f.blocks[k]!;
    const a = poolBlock(b, q[k]!);
    if (b.radial) {
      norm += b.weight * dotF64(a, a);
      for (let j = 0; j < n; j++) {
        local[j] = local[j]! + b.weight * dotF64(a, b.pooled[j]!);
      }
    } else {
      for (let j = 0; j < n; j++) {
        linear[j] = linear[j]! + b.weight * dotF64(a, b.pooled[j]!);
      }
    }
  }
  for (let i = 0; i < n; i++) {
    linear[i] = kernelValue(linear[i]!, local[i]!, norm, f.norms[i]!);
  }
  let centerSum = 0;
  for (let i = 0; i < n; i++) centerSum += linear[i]! * f.weights[i]!;
  const center = centerSum / f.ids.length;

  const rhs = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const row = f.lower[i]!;
    let v = (linear[i]! - center - f.centers[i]! + f.grand) * f.roots[i]!;
    for (let k = 0; k < i; k++) v -= row[k]! * rhs[k]!;
    rhs[i] = v / row[i]!;
  }
  for (let i = n - 1; i >= 0; i--) {
    rhs[i] = rhs[i]! / f.lower[i]![i]!;
    for (let j = 0; j < i; j++) {
      rhs[j] = rhs[j]! - f.lower[i]![j]! * rhs[i]!;
    }
  }
  const out = new Array<number>(f.counts.length);
  let start = 0;
  for (let i = 0; i < f.counts.length; i++) {
    const c = f.counts[i]!;
    let acc = 0;
    for (let k = 0; k < c; k++) {
      acc += rhs[start + k]! * f.roots[start + k]!;
    }
    out[i] = acc;
    start += c;
  }
  return out;
}

/**
 * Per-detector shortlist reranker with lazy reference unpacking and last-top4 fit cache.
 */
export class ShortlistRerankerV2 {
  private readonly unpacked = new Map<number, Descriptor[]>();
  private lastFit: ShortlistFit | null = null;

  constructor(
    private readonly packedReferences: readonly (readonly number[])[],
    private readonly transitions: boolean,
  ) {}

  adjust(
    scores: readonly number[],
    answers: readonly (readonly number[])[],
  ): number[] {
    if (answers.length !== 3 || answers.some((a) => a.length < 80)) {
      return [...scores];
    }
    const top = scores
      .map((_, i) => i)
      .sort((a, b) => scores[b]! - scores[a]!)
      .slice(0, Math.min(4, scores.length));
    if (top.length < 2) return [...scores];

    const sameTop =
      this.lastFit !== null &&
      this.lastFit.ids.length === top.length &&
      this.lastFit.ids.every((id, idx) => id === top[idx]);

    let fit = sameTop ? this.lastFit! : null;
    if (!fit) {
      const refs: Descriptor[] = [];
      const counts: number[] = [];
      for (const id of top) {
        let desc = this.unpacked.get(id);
        if (!desc) {
          const raw = this.packedReferences[id];
          if (!raw || raw.length === 0) return [...scores];
          desc = unpackReferenceGroups(raw, this.transitions);
          this.unpacked.set(id, desc);
        }
        counts.push(desc.length);
        for (const d of desc) refs.push(d);
      }
      if (refs.length > 1024) return [...scores];
      fit = fitShortlist(top, counts, refs, this.transitions);
      this.lastFit = fit;
    }

    const delta = predictShortlist(
      fit,
      describeGroup(answers, this.transitions),
    );
    const ranking = [...scores];
    for (let i = 0; i < top.length; i++) {
      const id = top[i]!;
      const next = ranking[id]! + delta[i]!;
      if (!Number.isFinite(next)) return [...scores];
      ranking[id] = next;
    }
    return ranking;
  }
}

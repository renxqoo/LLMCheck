/**
 * 20-block cross-answer feature descriptors for the MIT-licensed Top-4 shortlist
 * reranker ported from `Ikaleio/dubias` (`rerank_context.go`, `rerank_sequence.go`).
 */
import {
  countSequenceNumbers,
  hellingerFeature,
  orderedBlockFeature,
  positionKernelFeature,
  sequenceDynamicsFeature,
  vecMean,
} from "./features.ts";

export type Descriptor = number[][]; // 17 blocks (v1) or 20 blocks (v2 with transitions)

function roundToEven(x: number): number {
  const f = Math.floor(x);
  const frac = x - f;
  if (frac < 0.5) return f;
  if (frac > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

function stddev(x: readonly number[]): number {
  if (x.length === 0) return 0;
  const m = vecMean(x);
  let v = 0;
  for (let i = 0; i < x.length; i++) {
    const d = x[i]! - m;
    v += d * d;
  }
  return Math.sqrt(v / x.length);
}

function fraction(n: number, pred: (i: number) => boolean): number {
  if (n <= 0) return 0;
  let hits = 0;
  for (let i = 0; i < n; i++) {
    if (pred(i)) hits += 1;
  }
  return hits / n;
}

function average(n: number, fn: (i: number) => number): number {
  if (n <= 0) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) s += fn(i);
  return s / Math.max(n, 1);
}

function differences(x: readonly number[]): number[] {
  const out = new Array<number>(Math.max(0, x.length - 1));
  for (let i = 0; i < out.length; i++) out[i] = x[i + 1]! - x[i]!;
  return out;
}

function reversals(d: readonly number[]): number[] {
  const out = new Array<number>(Math.max(0, d.length - 1));
  for (let i = 0; i < out.length; i++) out[i] = d[i]! * d[i + 1]! < 0 ? 1 : 0;
  return out;
}

function signInt(v: number): number {
  return v > 0 ? 1 : v < 0 ? -1 : 0;
}

function copysign1(v: number): number {
  return v < 0 ? -1 : 1;
}

// ---------- Context descriptors (`rerank_context.go`) ----------

function contextShape(x: readonly number[]): number[] {
  const seen = new Uint8Array(356);
  const n = x.length;
  const rawDiff = differences(x);
  const t = reversals(rawDiff);
  const a = rawDiff.map((v) => Math.abs(v));
  return [
    vecMean(x),
    stddev(x),
    fraction(n, (i) => x[i]! <= 22),
    fraction(n, (i) => x[i]! >= 334),
    fraction(n, (i) => x[i]! < 100),
    fraction(n, (i) => Math.trunc(x[i]!) % 2 === 1),
    fraction(n, (i) => Math.trunc(x[i]!) % 10 === 0),
    fraction(n, (i) => Math.trunc(x[i]!) % 10 === 5),
    fraction(n, (i) => {
      const v = Math.trunc(x[i]!);
      const old = seen[v] !== 0;
      seen[v] = 1;
      return old;
    }),
    vecMean(a),
    stddev(a),
    fraction(n - 1, (i) => a[i]! <= 20),
    fraction(n - 1, (i) => a[i]! >= 200),
    fraction(n - 1, (i) => a[i]! >= 280),
    vecMean(t),
    fraction(n - 3, (i) => t[i]! * t[i + 1]! > 0),
    fraction(n - 1, (i) => Math.trunc(a[i]!) % 10 === 0),
    fraction(n - 1, (i) => Math.trunc(a[i]!) % 2 === 0),
  ];
}

function describeContext(x: readonly number[]): number[] {
  const out = contextShape(x);
  const n = x.length;
  const sorted = [...x].sort((a, b) => a - b);
  for (const q of [
    0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 0.975, 0.99,
  ]) {
    const p = (n - 1) * q;
    const lo = Math.floor(p);
    const hi = Math.ceil(p);
    const a = sorted[lo]!;
    out.push(a + (p - lo) * (sorted[hi]! - a));
  }
  for (const k of [5, 10, 20, 40, 80]) {
    out.push(
      fraction(n, (i) => x[i]! <= k),
      fraction(n, (i) => x[i]! > 355 - k),
    );
  }
  out.push(
    stddev(x),
    average(n, (i) => Math.abs(x[i]! - 178)),
    average(n, (i) => {
      const q = x[i]! - 178;
      return q * q * q * q;
    }),
  );

  for (const w of [2, 4, 8, 16, 32]) {
    const len = n - w;
    const nearest = new Array<number>(len);
    const means = new Array<number>(len);
    let small = 0;
    let large = 0;
    let spread = 0;
    const win = new Array<number>(w + 1);
    for (let i = 0; i < len; i++) {
      let best = 50;
      const target = x[i + w]!;
      let sum = target;
      win[w] = target;
      for (let j = 0; j < w; j++) {
        const v = x[i + j]!;
        win[j] = v;
        sum += v;
        const d = Math.abs(v - target);
        if (d < best) best = d;
      }
      nearest[i] = best;
      const mWin = sum / (w + 1);
      means[i] = mWin;
      let varSum = 0;
      for (let j = 0; j <= w; j++) {
        const dd = win[j]! - mWin;
        varSum += dd * dd;
      }
      spread += Math.sqrt(varSum / (w + 1));
      win.sort((a, b) => a - b);
      let lo = 355;
      let hi = 0;
      for (let j = 0; j < w; j++) {
        const gap = win[j + 1]! - win[j]!;
        if (gap < lo) lo = gap;
        if (gap > hi) hi = gap;
      }
      small += lo;
      large += hi;
    }
    const m = len;
    out.push(
      vecMean(nearest),
      stddev(nearest),
      fraction(len, (i) => nearest[i]! <= 2),
      fraction(len, (i) => nearest[i]! <= 10),
      fraction(len, (i) => nearest[i]! <= 20),
      small / m,
      large / m,
      spread / m,
      stddev(means),
    );
  }

  let a = 32;
  let b = 96;
  let c = n - 64;
  if (n < 163) {
    const cut = (i: number) => i * Math.floor(n / 4) + Math.min(i, n % 4);
    a = cut(1);
    b = cut(2);
    c = cut(3);
  }
  const pairs: Array<[readonly number[], readonly number[]]> = [
    [x.slice(0, a), x.slice(c)],
    [x.slice(a, b), x.slice(b, c)],
  ];
  for (const [left, right] of pairs) {
    const ls = contextShape(left);
    const rs = contextShape(right);
    for (let j = 0; j < ls.length; j++) out.push(ls[j]! - rs[j]!);
  }
  return out;
}

function overlapFeature(a: readonly number[], b: readonly number[]): number[] {
  const out: number[] = [];
  for (const k of [16, 48, 96, 160, 999]) {
    const uLen = Math.min(k, a.length);
    const vLen = Math.min(k, b.length);
    const n = Math.min(uLen, vLen);
    const left = new Int32Array(356);
    const right = new Int32Array(356);
    for (let i = 0; i < uLen; i++) left[a[i]!] = left[a[i]!]! + 1;
    for (let i = 0; i < vLen; i++) right[b[i]!] = right[b[i]!]! + 1;
    let prod = 0;
    let shared = 0;
    let both = 0;
    let either = 0;
    for (let j = 0; j < 356; j++) {
      const l = left[j]!;
      const r = right[j]!;
      prod += l * r;
      shared += l < r ? l : r;
      if (l > 0 && r > 0) both += 1;
      if (l + r > 0) either += 1;
    }
    out.push(
      fraction(n, (i) => a[i] === b[i]),
      fraction(n, (i) => Math.abs(a[i]! - b[i]!) <= 20),
      prod / (uLen * vLen),
      shared / n,
      both / either,
    );
  }
  return out;
}

// ---------- Sequence blocks (`rerank_sequence.go`) ----------

class Occurrences {
  readonly n: number;
  firstRepeat: number;
  readonly count = new Int32Array(356);
  readonly first = new Int32Array(356);
  readonly last = new Int32Array(356);
  readonly distinct: number[] = [];
  readonly gaps: number[] = [];
  readonly quarter = [0, 0, 0, 0];

  constructor(x: readonly number[]) {
    this.n = x.length;
    this.firstRepeat = x.length;
    for (let i = 0; i < x.length; i++) {
      const v = x[i]!;
      if (this.count[v] === 0) {
        this.first[v] = i;
      } else {
        if (i < this.firstRepeat) this.firstRepeat = i;
        const qIdx = Math.floor((4 * i) / x.length);
        this.quarter[qIdx] = this.quarter[qIdx]! + 1;
        this.gaps.push((i - this.last[v]!) / x.length);
      }
      this.count[v] = this.count[v]! + 1;
      this.last[v] = i;
    }
    for (let v = 0; v < 356; v++) {
      if (this.count[v]! > 0) this.distinct.push(v);
    }
  }

  ranks(x: readonly number[]): { rank: number[]; mid: number[] } {
    const below = new Int32Array(356);
    const seen = new Int32Array(356);
    for (let i = 1; i < 356; i++) {
      below[i] = below[i - 1]! + this.count[i - 1]!;
    }
    const rank = new Array<number>(x.length);
    const mid = new Array<number>(x.length);
    for (let i = 0; i < x.length; i++) {
      const v = x[i]!;
      mid[i] = (below[v]! + 0.5 * this.count[v]!) / x.length;
      rank[i] = (below[v]! + seen[v]! + 0.5) / x.length;
      seen[v] = seen[v]! + 1;
    }
    return { rank, mid };
  }

  recurrence(): number[] {
    const n = this.n;
    const out: number[] = [this.gaps.length / n, this.firstRepeat / n];
    const hist = [0, 0, 0, 0];
    let pairs = 0;
    for (const v of this.distinct) {
      const c = this.count[v]!;
      const idx = Math.min(c, 4) - 1;
      hist[idx] = hist[idx]! + 1;
      pairs += c * (c - 1);
    }
    for (const arr of [hist, this.quarter]) {
      for (const v of arr) out.push(v / n);
    }
    for (const t of [0.05, 0.1, 0.25, 0.5, 0.75, 1]) {
      let c = 0;
      for (const g of this.gaps) if (g <= t) c += 1;
      out.push(c / n);
    }
    const gap = this.gaps.length > 0 ? vecMean(this.gaps) : 0;
    out.push(gap, pairs / n);
    return out;
  }

  coverage(x: readonly number[]): number[] {
    const n = this.n;
    const k = this.distinct.length;
    const out: number[] = [];
    for (const f of [0.125, 0.25, 0.5, 0.75]) {
      const m = roundToEven(f * n);
      let used = 0;
      let repeated = 0;
      let hits = 0;
      for (const v of this.distinct) {
        if (this.first[v]! < m) {
          used += 1;
          if (this.count[v]! > 1) repeated += 1;
          hits += this.count[v]!;
        }
      }
      out.push(
        used / k,
        repeated / k,
        (hits - m) / (n - m),
        fraction(m, (i) => Math.trunc(x[i]!) % 5 === 0),
        fraction(m, (i) => Math.trunc(x[i]!) % 10 === 0),
        stddev(x.slice(0, m)),
        fraction(m, (i) => x[i]! < 100),
      );
    }
    for (const shift of [0, 8, 16, 32]) {
      const bins = new Array<number>(13).fill(0);
      for (const v of x) {
        const b = Math.floor((Math.trunc(v) + shift) / 32);
        bins[b] = bins[b]! + 1;
      }
      const used: number[] = [];
      let largest = 0;
      for (const v of bins) {
        if (v > 0) {
          used.push(v);
          if (v > largest) largest = v;
        }
      }
      const d = average(used.length - 1, (i) =>
        Math.abs(used[i + 1]! - used[i]!),
      );
      out.push(stddev(used), d, largest / n);
    }
    return out;
  }

  novelty(): number[] {
    const n = this.n;
    const k = this.distinct.length;
    const out: number[] = [];
    for (let eighth = 1; eighth <= 7; eighth++) {
      const m = roundToEven((n * eighth) / 8);
      let front = 0;
      let end = 0;
      let repeats = 0;
      let late = 0;
      let both = 0;
      let expected = 0;
      for (const v of this.distinct) {
        const p = this.first[v]! < m;
        const q = this.last[v]! >= n - m;
        const c = this.count[v]!;
        if (p) front += 1;
        if (q) end += 1;
        if (p && c > 1) repeats += 1;
        if (q && c > 1) late += 1;
        if (p && q) both += 1;
        let miss = 1;
        for (let i = 0; i < c; i++) {
          miss = (miss * Math.max(0, n - m - i)) / (n - i);
        }
        expected += 1 - miss;
      }
      out.push(
        (front - expected) / n,
        (end - expected) / n,
        repeats / k,
        late / k,
        both / k,
        (front - repeats) / k,
      );
    }
    for (const repeated of [false, true]) {
      const totals = [0, 0, 0, 0, 0, 0];
      for (const v of this.distinct) {
        if (this.count[v]! > 1 !== repeated) continue;
        const t = this.first[v]! / n;
        const u = v - 178;
        totals[0] = totals[0]! + 1;
        totals[1] = totals[1]! + Math.abs(u);
        totals[2] = totals[2]! + (v % 5 === 0 ? 1 : 0);
        totals[3] = totals[3]! + t;
        totals[4] = totals[4]! + (t - 0.5) * (t - 0.5);
        totals[5] = totals[5]! + u * t;
      }
      for (const val of totals) out.push(val / n);
    }
    return out;
  }
}

function directionsFeature(x: readonly number[]): number[] {
  const d = differences(x);
  const a = d.map((v) => Math.abs(v));
  const t = reversals(d);
  const out: number[] = [];
  const tMean = vecMean(t);
  for (const w of [2, 3, 4, 6, 9]) {
    const len = t.length - w + 1;
    const runs = new Array<number>(len);
    for (let i = 0; i < len; i++) runs[i] = vecMean(t.slice(i, i + w));
    const all = fraction(len, (i) => runs[i] === 1);
    out.push(
      all,
      all - Math.pow(tMean, w),
      fraction(len, (i) => runs[i] === 0),
      stddev(runs),
    );
  }
  const m = vecMean(a);
  for (const lag of [1, 2, 3, 4, 6, 8]) {
    const n = d.length - lag;
    out.push(
      average(
        n,
        (i) => signInt(Math.trunc(d[i]!)) * signInt(Math.trunc(d[i + lag]!)),
      ),
      average(n, (i) => (a[i]! - m) * (a[i + lag]! - m)),
    );
  }
  for (const [lo, hi] of [
    [0, 50],
    [50, 100],
    [100, 200],
    [200, 356],
  ] as const) {
    let hits = 0;
    let turns = 0;
    let small = 0;
    let close = 0;
    for (let i = 0; i < t.length; i++) {
      if (a[i]! >= lo && a[i]! < hi) {
        hits += 1;
        turns += t[i]!;
        if (a[i + 1]! < hi) small += 1;
        if (Math.abs(x[i + 2]! - x[i]!) <= 20) close += 1;
      }
    }
    out.push((turns + 0.5) / (hits + 1), small / t.length, close / t.length);
  }
  return out;
}

function rankFeatures(v: readonly number[]): number[] {
  const out: number[] = [];
  for (const lag of [1, 2, 3, 4, 5, 8, 10, 16]) {
    const n = v.length - lag;
    const d = new Array<number>(n);
    for (let i = 0; i < n; i++) d[i] = Math.abs(v[i]! - v[i + lag]!);
    out.push(
      vecMean(d),
      stddev(d),
      fraction(n, (i) => d[i]! < 0.05),
      fraction(n, (i) => d[i]! > 0.5),
      fraction(n, (i) => d[i]! > 0.8),
    );
  }
  for (const w of [4, 8, 16, 32]) {
    const n = v.length - w + 1;
    const means = new Array<number>(n);
    const ranges = new Array<number>(n);
    const devs = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const z = v.slice(i, i + w);
      let lo = 1;
      let hi = 0;
      for (const a of z) {
        if (a < lo) lo = a;
        if (a > hi) hi = a;
      }
      means[i] = vecMean(z);
      ranges[i] = hi - lo;
      devs[i] = stddev(z);
    }
    out.push(stddev(means), vecMean(ranges), stddev(devs), stddev(ranges));
  }
  return out;
}

function placementFeature(x: readonly number[]): number[] {
  const out = new Array<number>(712).fill(0);
  const denom = Math.max(1, x.length - 1);
  for (let i = 0; i < x.length; i++) {
    const v = x[i]!;
    const t = (2 * i) / denom - 1;
    out[v] = out[v]! + t;
    out[356 + v] = out[356 + v]! + (1.5 * t * t - 0.5);
  }
  return out;
}

function arithmeticFeature(x: readonly number[]): number[] {
  const n = x.length;
  const delta = new Array<number>(n - 1);
  for (let i = 0; i < n - 1; i++) delta[i] = Math.abs(x[i + 1]! - x[i]!);
  const out: number[] = [];
  for (const m of [2, 3, 5, 7, 10, 20, 25, 50, 100]) {
    out.push(
      fraction(n - 1, (i) => delta[i]! % m === 0),
      fraction(n - 1, (i) => (x[i]! + x[i + 1]!) % m === 0),
      fraction(n, (i) => x[i]! % m === 0),
      fraction(n - 2, (i) => Math.abs(delta[i]! - delta[i + 1]!) % m === 0),
    );
  }
  for (const lag of [1, 2, 3, 5, 10]) {
    for (const m of [10, 100]) {
      out.push(
        fraction(
          n - lag,
          (i) => Math.trunc(x[i]! / m) === Math.trunc(x[i + lag]! / m),
        ),
      );
    }
    for (const m of [10, 100]) {
      out.push(fraction(n - lag, (i) => x[i]! % m === x[i + lag]! % m));
    }
  }
  return out;
}

function motionFeature(x: readonly number[], mid: readonly number[]): number[] {
  const scaled = x.map((v) => (v - 1) / 354);
  const n = x.length - 2;
  const out: number[] = [];
  for (const v of [mid, scaled]) {
    const d = differences(v);
    const turns = reversals(d);
    const r = new Array<number>(n);
    const s = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      r[i] = d[i]! > 0 ? turns[i]! - v[i + 1]! : turns[i]! - (1 - v[i + 1]!);
      const b = v[i + 1]!;
      s[i] = Math.abs(d[i + 1]!) - (0.5 - b + b * b);
    }
    for (const z of [r, s]) {
      out.push(
        vecMean(z),
        stddev(z),
        average(n, (i) => z[i]! * Math.abs(d[i]!)),
        average(n, (i) => z[i]! * Math.abs(v[i + 1]! - 0.5)),
        average(n, (i) => z[i]! * (d[i]! > 0 ? 1 : 0)),
        average(n, (i) => z[i]! * v[i + 1]!),
        average(n, (i) => z[i]! * (Math.abs(d[i]!) < 0.25 ? 1 : 0)),
      );
    }
    out.push(
      fraction(n, (i) => Math.abs(v[i + 2]! - v[i]!) < Math.abs(d[i]!)),
      average(n, (i) =>
        d[i] === 0 ? 0 : (v[i]! - v[i + 2]!) * copysign1(d[i]!),
      ),
      average(n, (i) => turns[i]! * Math.abs(d[i + 1]!)),
      average(n, (i) => (1 - turns[i]!) * Math.abs(d[i + 1]!)),
      average(n, (i) => Math.abs(d[i + 1]! + d[i]!)),
      average(n, (i) => Math.abs(d[i + 1]!) - Math.abs(d[i]!) * turns[i]!),
    );
    for (const lag of [1, 2, 3, 5, 10]) {
      for (const [p0, p1] of [
        [r, r],
        [s, s],
        [s, r],
      ] as const) {
        let acc = 0;
        const len = n - lag;
        for (let i = 0; i < len; i++) acc += p0[i + lag]! * p1[i]!;
        out.push(acc / len);
      }
    }
  }
  return out;
}

function neighborhoodFeature(x: readonly number[]): number[] {
  const out: number[] = [];
  for (const w of [3, 6, 12, 24, 48]) {
    const stats = new Float64Array(11);
    const len = x.length - w;
    const ranks = new Array<number>(len);
    for (let i = 0; i < len; i++) {
      const prev = x.slice(i, i + w);
      const y = x[i + w]!;
      let lo = y;
      let hi = 356 - y;
      let below = 0;
      let seen = false;
      for (const v of prev) {
        if (v < y) {
          const gap = y - v;
          if (gap < lo) lo = gap;
          below += 1;
        } else if (v > y) {
          const gap = v - y;
          if (gap < hi) hi = gap;
        } else {
          seen = true;
        }
      }
      const rank = below / w;
      ranks[i] = rank;
      const p = lo / (lo + hi);
      const dev = Math.abs(y - vecMean(prev)) / Math.max(stddev(prev), 1);
      stats[0] = stats[0]! + (rank === 0 ? 1 : 0);
      stats[1] = stats[1]! + (rank === 1 ? 1 : 0);
      stats[2] = stats[2]! + Math.abs(rank - 0.5);
      stats[3] = stats[3]! + Math.abs(p - 0.5);
      stats[4] = stats[4]! + (p < 0.1 ? 1 : 0);
      stats[5] = stats[5]! + (p > 0.9 ? 1 : 0);
      stats[6] = stats[6]! + ((lo + hi) * w) / 355;
      stats[7] = stats[7]! + (Math.min(lo, hi) * w) / 355;
      stats[8] = stats[8]! + (seen ? 1 : 0);
      stats[9] = stats[9]! + dev;
      stats[10] = stats[10]! + (dev > 1 ? 1 : 0);
    }
    out.push(stddev(ranks));
    for (let j = 0; j < 11; j++) out.push(stats[j]! / len);
  }
  return out;
}

function variationFeature(x: readonly number[]): number[] {
  const out: number[] = [];
  for (const w of [16, 48]) {
    const n = Math.floor((x.length - w) / 4) + 1;
    const cols: number[][] = Array.from({ length: 7 }, () => new Array(n));
    for (let i = 0; i < n; i++) {
      const z = x.slice(4 * i, 4 * i + w);
      let jump = 0;
      let small = 0;
      let turn = 0;
      let round = 0;
      let low = 0;
      let edge = 0;
      for (let j = 0; j < w; j++) {
        const v = z[j]!;
        if (j > 0) {
          const d = Math.abs(v - z[j - 1]!);
          jump += d;
          if (d <= 20) small += 1;
        }
        if (j > 1 && (v - z[j - 1]!) * (z[j - 1]! - z[j - 2]!) < 0) {
          turn += 1;
        }
        if (Math.trunc(v) % 5 === 0) round += 1;
        if (v < 100) low += 1;
        if (v <= 22 || v >= 334) edge += 1;
      }
      cols[0]![i] = stddev(z);
      cols[1]![i] = jump / (w - 1);
      cols[2]![i] = small / (w - 1);
      cols[3]![i] = turn / (w - 2);
      cols[4]![i] = round / w;
      cols[5]![i] = low / w;
      cols[6]![i] = edge / w;
    }
    const half = Math.floor(n / 2);
    for (let i = 0; i < 7; i++) {
      const c = cols[i]!;
      const m = vecMean(c);
      out.push(
        m,
        stddev(c),
        c[n - 1]! - c[0]!,
        vecMean(c.slice(half)) - vecMean(c.slice(0, half)),
      );
      for (let k = i + 1; k < 7; k++) {
        const b = cols[k]!;
        const u = vecMean(b);
        let cov = 0;
        for (let j = 0; j < n; j++) cov += (c[j]! - m) * (b[j]! - u);
        out.push(cov / (n - 1));
      }
    }
  }
  return out;
}

function transitionFeatures(
  x: readonly number[],
): [number[], number[], number[]] {
  const bins = x.map((v) => Math.trunc((v - 1) / 71));
  const pairs = new Array<number>(100).fill(0);
  const triples = new Array<number>(125).fill(0);
  const moves = new Array<number>(24).fill(0);
  for (let lag = 2; lag <= 5; lag++) {
    const w = 1 / (x.length - lag);
    for (let i = lag; i < x.length; i++) {
      const idx = 25 * (lag - 2) + 5 * bins[i - lag]! + bins[i]!;
      pairs[idx] = pairs[idx]! + w;
    }
  }
  const w = 1 / (x.length - 2);
  for (let i = 2; i < x.length; i++) {
    const tIdx = 25 * bins[i - 2]! + 5 * bins[i - 1]! + bins[i]!;
    triples[tIdx] = triples[tIdx]! + w;
    const a = x[i - 1]! - x[i - 2]!;
    const b = x[i]! - x[i - 1]!;
    let mIdx =
      6 * Math.trunc((Math.abs(a) * 4) / 355) +
      Math.trunc((Math.abs(b) * 3) / 355);
    if (a * b < 0) mIdx += 3;
    moves[mIdx] = moves[mIdx]! + w;
  }
  return [pairs, triples, moves];
}

function summaryFeature(x: readonly number[]): number[] {
  const n = x.length;
  const u = x.map((v) => (v - 178) / 177);
  const q = u.map((v) => Math.abs(v));
  const d = differences(x);
  const t = reversals(d);
  return [
    vecMean(u),
    stddev(u),
    vecMean(q),
    average(n, (i) => q[i]! * q[i]! * q[i]!),
    average(n, (i) => {
      const v = q[i]! * q[i]! * q[i]!;
      return v * v;
    }),
    fraction(n, (i) => q[i]! > 0.75),
    fraction(n, (i) => q[i]! > 0.9),
    fraction(n, (i) => Math.trunc(x[i]!) % 2 === 1),
    fraction(n, (i) => Math.trunc(x[i]!) % 5 === 0),
    fraction(n, (i) => Math.trunc(x[i]!) % 10 === 0),
    vecMean(t),
    fraction(t.length - 1, (i) => t[i]! * t[i + 1]! > 0),
    average(n - 1, (i) => Math.abs(d[i]!)) / 355,
    fraction(n - 1, (i) => Math.abs(d[i]!) <= 20),
    fraction(n - 1, (i) => Math.abs(d[i]!) > 200),
    fraction(n - 1, (i) => Math.abs(d[i]!) > 280),
  ];
}

export function describeGroup(
  answers: readonly (readonly number[])[],
  transitions: boolean,
): Descriptor {
  const blockCount = transitions ? 20 : 17;
  const out: number[][] = Array.from({ length: blockCount }, () => []);
  const descriptions: number[][] = [];

  for (let i = 0; i < 3; i++) {
    const x = answers[i]!;
    descriptions.push(describeContext(x));
    const occ = new Occurrences(x);
    const { rank, mid } = occ.ranks(x);
    const parts: number[][] = [
      hellingerFeature(countSequenceNumbers(x)),
      orderedBlockFeature(x),
      positionKernelFeature(x),
      sequenceDynamicsFeature(x),
      occ.recurrence(),
      directionsFeature(x),
      rankFeatures(rank),
      occ.coverage(x),
      placementFeature(x),
      arithmeticFeature(x),
      motionFeature(x, mid),
      neighborhoodFeature(x),
      occ.novelty(),
      variationFeature(x),
      summaryFeature(x),
    ];
    for (let j = 0; j < parts.length; j++) {
      const row = parts[j]!;
      const dest = out[j]!;
      for (let k = 0; k < row.length; k++) dest.push(row[k]!);
    }
    if (transitions) {
      const tr = transitionFeatures(x);
      for (let j = 0; j < 3; j++) {
        const row = tr[j]!;
        const dest = out[17 + j]!;
        for (let k = 0; k < row.length; k++) dest.push(row[k]!);
      }
    }
  }

  for (const [a, b] of [
    [0, 1],
    [0, 2],
    [1, 2],
  ] as const) {
    const ov = overlapFeature(answers[a]!, answers[b]!);
    for (let k = 0; k < ov.length; k++) out[15]!.push(ov[k]!);
  }
  const d0 = descriptions[0]!;
  const d1 = descriptions[1]!;
  const d2 = descriptions[2]!;
  const spread = new Array<number>(d0.length);
  for (let i = 0; i < d0.length; i++) {
    spread[i] = stddev([d0[i]!, d1[i]!, d2[i]!]);
  }
  out[16] = spread;
  return out;
}

export function unpackReferenceGroups(
  words: readonly number[],
  transitions: boolean,
): Descriptor[] {
  if (
    words.length === 0 ||
    words[0]! < 1 ||
    words[0]! > 1024 ||
    Math.trunc(words[0]!) !== words[0]!
  ) {
    throw new Error("Invalid shortlist reference groups");
  }
  const groupCount = Math.trunc(words[0]!);
  const groups: Descriptor[] = new Array(groupCount);
  let pos = 1;
  for (let g = 0; g < groupCount; g++) {
    const triple: number[][] = new Array(3);
    for (let j = 0; j < 3; j++) {
      if (pos >= words.length) {
        throw new Error("Truncated shortlist reference group");
      }
      const n = words[pos]!;
      if (n < 80 || n > words.length - pos - 1 || Math.trunc(n) !== n) {
        throw new Error("Invalid shortlist answer length");
      }
      pos += 1;
      const ans = new Array<number>(n);
      for (let k = 0; k < n; k++) {
        const val = words[pos + k]!;
        if (val < 1 || val > 355 || Math.trunc(val) !== val) {
          throw new Error("Invalid shortlist answer value");
        }
        ans[k] = val;
      }
      triple[j] = ans;
      pos += n;
    }
    groups[g] = describeGroup(triple, transitions);
  }
  if (pos !== words.length) {
    throw new Error("Trailing shortlist reference data");
  }
  return groups;
}
